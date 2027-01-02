import type { CatalogService, CatalogSnapshot, Marketplace, PluginMetadata, RepositorySource } from "@innocenceharness/harness-plugin-catalog";
import { PluginCatalogErrorReasons, type PluginCatalogApi, type PluginSettingsSnapshot } from "../shared/pluginCatalogIpc";
import type { PluginInventory } from "../shared/ipc";
import { sanitizeDiagnosticText } from "./diagnosticSanitizer";
import { logger } from "./logger";

/** 预览/已安装元数据中的包作者文本在进入渲染层前统一脱敏。 */
function sanitizeMetadata<T extends PluginMetadata>(row: T): T {
  return {
    ...row,
    name: sanitizeDiagnosticText(row.name),
    version: sanitizeDiagnosticText(row.version),
    title: sanitizeDiagnosticText(row.title),
    description: sanitizeDiagnosticText(row.description),
    loadable: row.loadable?.map((item) => ({
      ...item, file: sanitizeDiagnosticText(item.file),
      ...(item.invocation && { invocation: "/" + sanitizeDiagnosticText(item.invocation.replace(/^\//, "")) }),
    })),
    skipped: row.skipped?.map((item) => ({ ...item, ...(item.file && { file: sanitizeDiagnosticText(item.file) }) })),
    unsupported: row.unsupported.map((value) => sanitizeDiagnosticText(value)),
  };
}

function sanitizeMarket(row: Marketplace): Marketplace {
  return {
    ...row,
    title: sanitizeDiagnosticText(row.title),
    ...(row.syncError !== undefined ? { syncError: sanitizeDiagnosticText(row.syncError) } : {}),
    entries: row.entries.map((entry) => ({
      ...entry,
      name: sanitizeDiagnosticText(entry.name),
      ...(entry.category && { category: sanitizeDiagnosticText(entry.category) }),
      description: sanitizeDiagnosticText(entry.description),
      version: entry.version === undefined ? undefined : sanitizeDiagnosticText(entry.version),
      ...(entry.unavailable !== undefined ? { unavailable: sanitizeDiagnosticText(entry.unavailable) } : {}),
    })),
  };
}

function sanitizeSnapshot(snapshot: CatalogSnapshot) {
  return {
    markets: snapshot.markets.map(sanitizeMarket),
    installed: snapshot.installed.map((row) => sanitizeMetadata(row)),
  };
}

/** 仅稳定句直通；其余异常只向渲染层返回安全分类，宿主日志同样脱敏后再写入，避免日志导出泄露凭据。 */
function safeError(error: unknown, fallback: (typeof PluginCatalogErrorReasons)[keyof typeof PluginCatalogErrorReasons], context: string): Error {
  const detail = error instanceof Error ? error.message : String(error);
  const stable = Object.values(PluginCatalogErrorReasons).find((reason) => detail.startsWith(reason));
  if (stable) return new Error(detail === `${stable} Preview the repository again.` ? detail : stable);
  logger.error(`${context}: ${sanitizeDiagnosticText(detail)}`);
  return new Error(fallback);
}

export function createPluginSettingsService(ports: {
  catalog: CatalogService;
  closing?(): boolean;
  inventory(): Promise<PluginInventory>;
  setEnabled(id: string, enabled: boolean): Promise<unknown>;
  changed(): void | Promise<void>;
  uninstallVerification?: (id: string) => Promise<boolean>;
}): PluginCatalogApi {
  function assertOpen() {
    if (ports.closing?.()) throw new Error(PluginCatalogErrorReasons.sourceUnavailable);
  }
  async function whileOpen<T>(action: () => Promise<T>): Promise<T> {
    assertOpen();
    try { return await action(); }
    catch (error) {
      // 退出会取消市场同步，连带拒绝已入队的轮询。只按宿主生命周期识别，不能匹配异常文案。
      assertOpen();
      throw error;
    }
  }
  function rendererAction<T>(action: () => Promise<T>, fallback: (typeof PluginCatalogErrorReasons)[keyof typeof PluginCatalogErrorReasons], context: string): Promise<T> {
    return whileOpen(action).catch((error: unknown) => { throw safeError(error, fallback, context); });
  }
  const change = async (action: () => Promise<void>) => { await action(); await ports.changed(); };
  const sanitizedCatalog: CatalogService = {
    ...ports.catalog,
    snapshot() {
      return ports.catalog.snapshot().then(sanitizeSnapshot);
    },
    preview: (source: RepositorySource) => ports.catalog.preview(source).then((row) => sanitizeMetadata(row)),
    async install(token: string) {
      await rendererAction(() => ports.catalog.install(token), PluginCatalogErrorReasons.updatePreserved, "plugin install failed");
      await ports.changed();
    },
    async uninstall(id: string) {
      await rendererAction(() => ports.catalog.uninstall(id), PluginCatalogErrorReasons.sourceUnavailable, "plugin uninstall failed");
      const verify = ports.uninstallVerification;
      if (verify && !await whileOpen(() => verify(id))) throw new Error(PluginCatalogErrorReasons.sourceUnavailable);
      await ports.changed();
    },
  };
  let cached: PluginSettingsSnapshot | undefined;
  const invalidate = () => { cached = undefined; };
  const mutating = async (action: () => Promise<void>) => { invalidate(); try { await action(); } finally { invalidate(); } };
  return {
    async pluginCatalogSnapshot(force?: boolean) {
      assertOpen();
      if (force !== true && cached) return cached;
      const result = await rendererAction(() => sanitizedCatalog.snapshot(), PluginCatalogErrorReasons.sourceUnavailable, "plugin snapshot failed");
      assertOpen();
      const inventory = await ports.inventory();
      assertOpen();
      const snapshot: PluginSettingsSnapshot = {
        ...result,
        inventory: inventory.map((entry) => ({ ...entry, title: sanitizeDiagnosticText(entry.title) })),
      };
      cached = snapshot.markets.some((row) => row.syncing) ? undefined : snapshot;
      return snapshot;
    },
    pluginMarketAdd: (source) => mutating(() => rendererAction(() => ports.catalog.addMarket(source), PluginCatalogErrorReasons.sourceUnavailable, "plugin market add failed")),
    pluginMarketRefresh: (id) => mutating(() => rendererAction(() => ports.catalog.refreshMarket(id), PluginCatalogErrorReasons.sourceUnavailable, "plugin market refresh failed")),
    pluginMarketRemove: (id) => mutating(() => rendererAction(() => ports.catalog.removeMarket(id), PluginCatalogErrorReasons.sourceUnavailable, "plugin market remove failed")),
    pluginPreview: (source) => rendererAction(() => sanitizedCatalog.preview(source), PluginCatalogErrorReasons.sourceUnavailable, "plugin preview failed"),
    pluginInstall: (token) => mutating(() => sanitizedCatalog.install(token)),
    pluginDiscard: (token) => mutating(() => rendererAction(() => ports.catalog.discard(token), PluginCatalogErrorReasons.sourceUnavailable, "plugin discard failed")),
    pluginUninstall: (id) => mutating(() => sanitizedCatalog.uninstall(id)),
    pluginSetEnabled: (id, enabled) => mutating(() => change(async () => {
      assertOpen();
      if (typeof enabled !== "boolean") throw new Error("Invalid plugin state.");
      const entry = (await ports.inventory()).find((row) => row.id === id);
      assertOpen();
      if (!entry?.toggleable || entry.core) throw new Error("This plugin cannot be toggled.");
      if (entry.via === "project") throw new Error("This plugin is controlled by project settings.");
      await ports.setEnabled(id, enabled);
    })),
  };
}

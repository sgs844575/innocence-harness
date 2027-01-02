import { lstat, mkdir, mkdtemp, readdir, rm } from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { exists, json, record, safePath, string, validateTree } from "./files";
import { gitPort, normalizeSource, type GitPort } from "./git";
import { bundleManifest, inspectPlugin } from "./metadata";
import { readMarketplace } from "./marketplace";
import { createMarketStore, sourceIdentity as identity, type DefaultMarketplace } from "./marketStore";
import { installedDirectory, installPrepared, receipt, recoverForSource, recoverInterruptedUpdates, uninstallManaged } from "./updateRecovery";
import type { CatalogService, InstalledPlugin, InstallPreview, Marketplace, RepositorySource, SkillEnvironmentPorts, SkillEnvironmentSnapshot } from "./protocol";

const installationId = (source: RepositorySource) => `installed-${identity(source)}`;

/** 启动时只清理上次进程遗留的下载目录，保留可能用于恢复的安装备份。 */
async function sweepFetchDirectories(stateRoot: string): Promise<void> {
  const staging = path.join(stateRoot, "staging");
  try {
    for (const entry of await readdir(staging, { withFileTypes: true })) {
      if (entry.isDirectory() && entry.name.startsWith("fetch-")) {
        try { await rm(path.join(staging, entry.name), { recursive: true, force: true }); }
        catch { /* 单个残留目录清理失败不阻断服务启动。 */ }
      }
    }
  } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
}

/** 旧回执记录来源和包信息，未改写原始清单。仅核对目录归属，不把清单名用作装载地址。 */
export async function isManagedNativeInstallation(dir: string, pkg: Record<string, unknown>): Promise<boolean> {
  const id = path.basename(dir);
  if (!installedDirectory.test(id)) return false;
  try {
    const file = path.join(dir, receipt);
    if (!(await lstat(file)).isFile()) return false;
    const row = record(await json(file));
    if (row.id !== id || row.format !== "native" || row.installable !== true ||
        !string(pkg.name).trim() || row.name !== pkg.name || row.version !== (string(pkg.version) || "unversioned") ||
        typeof row.title !== "string" || typeof row.description !== "string" ||
        !Array.isArray(row.components) || row.components.length !== 1 || row.components[0] !== "runtime" ||
        !Array.isArray(row.unsupported) || row.unsupported.length > 0 ||
        !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(string(row.commit)) ||
        !Number.isFinite(Date.parse(string(row.installedAt)))) return false;
    const { url, path: subdir, ref } = record(row.source);
    if (typeof url !== "string" || typeof subdir !== "string" ||
        (ref !== undefined && typeof ref !== "string")) return false;
    // 回执中已经是安装时的原文。这里仅校验，重复规整会再次剥掉前导 ./。
    const source = { url, path: subdir, ref };
    normalizeSource(source);
    return installationId(source) === id && !(await bundleManifest(dir));
  } catch {
    return false;
  }
}

interface Prepared { preview: InstallPreview; temp: string; root: string; pluginsRoot: string }
export interface CatalogServicePorts extends SkillEnvironmentPorts { getStateRoot(): string; getPluginRoot(): string; git?: GitPort; defaultMarkets?: readonly DefaultMarketplace[] }
export function createCatalogService(ports: CatalogServicePorts): CatalogService {
  const previews = new Map<string, Prepared>();
  const abort = new AbortController();
  const activeSyncs = new Set<string>();
  // 首次下载与释放都要等扫描结束，避免清掉当前预览或释放后继续访问目录。
  let queue: Promise<unknown> = sweepFetchDirectories(ports.getStateRoot()).catch(() => undefined);
  let disposed = false;
  const serial = <T>(action: () => Promise<T>): Promise<T> => {
    const next = queue.then(() => { if (disposed) throw new Error("Plugin service is closed."); return action(); });
    queue = next.catch(() => undefined); return next;
  };
  const stateFile = () => path.join(ports.getStateRoot(), "marketplaces.json");
  const marketStore = createMarketStore(stateFile, ports.defaultMarkets ?? []);
  const markets = marketStore.read;
  const collectEnvironment = async (): Promise<SkillEnvironmentSnapshot | undefined> => ports.environmentSkillSnapshot?.();
  const environmentNames = (environment: SkillEnvironmentSnapshot, pluginId: string): readonly string[] => environment.byPlugin[pluginId] ?? environment.all;
  const inspect = async (root: string, pluginId: string, environment?: SkillEnvironmentSnapshot) => {
    const names = environment ? environmentNames(environment, pluginId) : await ports.environmentSkillNames?.(pluginId);
    return inspectPlugin(root, names ? { existingSkillNames: new Set(names) } : undefined);
  };
  const acquire = async (input: RepositorySource) => {
    const source = normalizeSource(input);
    const staging = path.join(ports.getStateRoot(), "staging");
    await mkdir(staging, { recursive: true });
    const temp = await mkdtemp(path.join(staging, "fetch-"));
    try {
      const checkout = path.join(temp, "repo");
      const commit = await (ports.git ?? gitPort).checkout(source, checkout, abort.signal);
      const root = await safePath(checkout, source.path ?? ".");
      await validateTree(root);
      return { temp, root, source, commit };
    } catch (error) { await rm(temp, { recursive: true, force: true }); throw error; }
  };
  const fetchMarket = async (input: RepositorySource): Promise<Marketplace> => {
    const fetched = await acquire(input);
    try {
      const catalog = await readMarketplace(fetched.root, fetched.source);
      const title = ports.defaultMarkets?.find((entry) => identity(normalizeSource(entry.source)) === identity(fetched.source))?.title ?? catalog.title;
      return { id: identity(fetched.source), source: fetched.source, updatedAt: new Date().toISOString(), ...catalog, title };
    }
    finally { await rm(fetched.temp, { recursive: true, force: true }); }
  };
  const installed = async (environment?: SkillEnvironmentSnapshot): Promise<InstalledPlugin[]> => {
    const root = ports.getPluginRoot();
    if (!await exists(root)) return [];
    const result: InstalledPlugin[] = [];
    for (const entry of await readdir(root, { withFileTypes: true })) {
      if (!entry.isDirectory() || !installedDirectory.test(entry.name)) continue;
      const row = record(await json(path.join(root, entry.name, receipt)));
      if (row.id === entry.name && typeof row.commit === "string") {
        try { result.push({ ...row, ...await inspect(path.join(root, entry.name), entry.name, environment) } as unknown as InstalledPlugin); }
        catch (error) { result.push({ ...row, components: [], installable: false, unsupported: [`Invalid installation: ${error instanceof Error ? error.message : String(error)}`], blocked: "no-components" } as unknown as InstalledPlugin); }
      }
    }
    return result;
  };
  // Market syncs run on the serial queue after the scheduling snapshot returns, so first opens stay responsive.
  const scheduleSync = (base: Marketplace): void => {
    activeSyncs.add(base.id);
    void serial(async () => {
      let next: Marketplace;
      try { next = await fetchMarket(base.source); }
      catch (error) {
        if (abort.signal.aborted) { activeSyncs.delete(base.id); return; }
        next = { ...base, syncError: error instanceof Error ? error.message : String(error) };
      }
      activeSyncs.delete(base.id);
      await marketStore.write((await markets()).map((row) => row.id === base.id ? next : row));
    }).catch(() => undefined);
  };
  return {
    snapshot: () => serial(async () => {
      const all = await markets();
      let changed = false;
      for (let index = 0; index < all.length; index++) {
        const row = all[index];
        // A persisted syncing flag without a live task is debris from a previous run; resync it.
        if (row.updatedAt || row.syncError || (row.syncing && activeSyncs.has(row.id))) continue;
        const base: Marketplace = { ...row, syncing: undefined };
        all[index] = { ...base, syncing: true };
        scheduleSync(base);
        changed = true;
      }
      if (changed) await marketStore.write(all);
      await recoverInterruptedUpdates(ports.getPluginRoot());
      const environment = await collectEnvironment();
      return { markets: all, installed: await installed(environment) };
    }),
    addMarket: (source) => serial(async () => {
      const row = await fetchMarket(source);
      const all = await markets();
      await marketStore.write([...all.filter((item) => item.id !== row.id), row]);
    }),
    refreshMarket: (id) => serial(async () => {
      const all = await markets();
      const previous = all.find((row) => row.id === id);
      if (!previous) throw new Error("Unknown marketplace.");
      const next = await fetchMarket(previous.source);
      await marketStore.write(all.map((row) => row.id === id ? next : row));
    }),
    removeMarket: (id) => serial(async () => { await marketStore.write((await markets()).filter((row) => row.id !== id)); }),
    preview: (source) => serial(async () => {
      // One install dialog owns one preview. Replacing it releases its downloaded tree.
      for (const item of previews.values()) await rm(item.temp, { recursive: true, force: true });
      previews.clear();
      const fetched = await acquire(source);
      try {
        const id = installationId(fetched.source);
        await recoverForSource(ports.getPluginRoot(), id);
        const environment = await collectEnvironment();
        const metadata = await inspect(fetched.root, id, environment);
        const preview: InstallPreview = { ...metadata, id, token: randomUUID(), source: fetched.source, commit: fetched.commit, replacing: (await installed(environment)).some((row) => row.id === id) };
        previews.set(preview.token, { preview, temp: fetched.temp, root: fetched.root, pluginsRoot: ports.getPluginRoot() });
        return preview;
      } catch (error) { await rm(fetched.temp, { recursive: true, force: true }); throw error; }
    }),
    install: (token) => serial(async () => {
      const item = previews.get(token);
      if (!item) throw new Error("Install preview expired. Preview the repository again.");
      if (!item.preview.installable) throw new Error("This plugin has no supported executable components.");
      if (item.pluginsRoot !== ports.getPluginRoot()) throw new Error("Plugin root changed. Preview the repository again.");
      await installPrepared(item.pluginsRoot, item.root, item.preview);
      previews.delete(token);
      // 新版已发布。清理失败留待下次启动，不能误报旧版已恢复。
      await rm(item.temp, { recursive: true, force: true }).catch(() => undefined);
    }),
    discard: (token) => serial(async () => {
      const item = previews.get(token);
      if (item) { await rm(item.temp, { recursive: true, force: true }); previews.delete(token); }
    }),
    uninstall: (id) => serial(() => uninstallManaged(ports.getPluginRoot(), id)),
    async dispose() {
      disposed = true; abort.abort(); await queue;
      for (const item of previews.values()) await rm(item.temp, { recursive: true, force: true });
      previews.clear();
    },
  };
}

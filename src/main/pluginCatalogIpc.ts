import { app, BrowserWindow, ipcMain } from "electron";
import path from "node:path";
import { createCatalogService } from "@innocenceharness/harness-plugin-catalog";
import { PluginCatalogChannels } from "../shared/pluginCatalogIpc";
import { IPC } from "../shared/ipc";
import { appDataRoot } from "./appDataRoot";
import { defaultUserPluginRoot } from "./pluginBoot/compose";
import { bootPaths, getHarnessSettings, getPluginInventory, setHarnessSettings, disposeLspRuntime } from "./harnessGlue";
import { createPluginSettingsService } from "./pluginCatalogService";
import { currentTestOverrides } from "./testOverrides";
import { defaultPluginMarkets } from "./defaultPluginMarkets";
import { refreshSessionCatalog } from "./sessionCatalogRevision";
import { createSkillValidationHost } from "./skillValidationHost";
import { hostShutdownGate } from "./shutdown";

let closeCatalog: (() => Promise<void>) | undefined;
export function registerPluginCatalogIpc(onChange?: () => Promise<void>): void {
  const pluginRoot = () => currentTestOverrides(app.isPackaged).userPluginRoot ?? defaultUserPluginRoot();
  const workspaceRoot = () => getHarnessSettings().workspaceRoot;
  const validation = createSkillValidationHost({
    workspaceRoot,
    userDataRoot: appDataRoot,
    builtinRoot: () => bootPaths().builtinRoot,
    pluginRoot,
    settings: getHarnessSettings,
    inventory: getPluginInventory,
  });
  const catalog = createCatalogService({
    defaultMarkets: defaultPluginMarkets,
    getStateRoot: () => path.join(appDataRoot(), "plugin-catalog"),
    getPluginRoot: pluginRoot,
    environmentSkillNames: (pluginId) => validation.names(pluginId),
    environmentSkillSnapshot: () => validation.environmentSnapshot(),
  });
  // 先关闭本次注册的入口，再取消同步并等候预览目录清理。并发退出共用一次释放。
  let closed = false;
  let cleanup: Promise<void> | undefined;
  const closing = () => closed || hostShutdownGate.isShuttingDown();
  closeCatalog = () => {
    closed = true;
    return cleanup ??= catalog.dispose();
  };
  const api = createPluginSettingsService({
    catalog, closing, inventory: getPluginInventory,
    setEnabled: (id, enabled) => setHarnessSettings({ pluginToggleChanges: { [id]: enabled } }),
    changed: async () => {
      refreshSessionCatalog();
      await onChange?.();
      await disposeLspRuntime();
      for (const win of BrowserWindow.getAllWindows()) win.webContents.send(IPC.pluginsChanged);
    },
    uninstallVerification: async (id: string) => {
      const remaining = await catalog.snapshot();
      const rows = (await validation.report()).rows;
      return !remaining.installed.some((row) => row.id === id) && !rows.some((row) => row.pluginId === id);
    },
  });
  for (const [method, channel] of Object.entries(PluginCatalogChannels)) {
    ipcMain.handle(channel, (_event, ...args: unknown[]) => Reflect.apply(api[method as keyof typeof api], api, args));
  }
}
export async function disposePluginCatalog(): Promise<void> { await closeCatalog?.(); }

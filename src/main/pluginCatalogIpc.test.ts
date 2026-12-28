import { expect, it, vi } from "vitest";
import { PluginCatalogChannels } from "../shared/pluginCatalogIpc";
import { registerPluginCatalogIpc } from "./pluginCatalogIpc";
import { sessionCatalogKey } from "./sessionCatalogRevision";

const host = vi.hoisted(() => ({
  handlers: new Map<string, (...args: unknown[]) => Promise<void>>(),
  catalog: { install: vi.fn(), uninstall: vi.fn(), refreshMarket: vi.fn() },
  dispose: vi.fn(),
  send: vi.fn(),
}));

vi.mock("electron", () => ({
  app: { isPackaged: false },
  ipcMain: { handle: (channel: string, callback: (...args: unknown[]) => Promise<void>) => host.handlers.set(channel, callback) },
  BrowserWindow: { getAllWindows: () => [{ webContents: { send: host.send } }] },
}));
vi.mock("@innocenceharness/harness-plugin-catalog", () => ({ createCatalogService: () => host.catalog }));
vi.mock("./harnessGlue", () => ({
  getPluginInventory: vi.fn(), setHarnessSettings: vi.fn(), disposeLspRuntime: host.dispose,
}));
vi.mock("./pluginBoot/compose", () => ({ defaultUserPluginRoot: vi.fn() }));
vi.mock("./appDataRoot", () => ({ appDataRoot: vi.fn() }));
vi.mock("./testOverrides", () => ({ currentTestOverrides: vi.fn() }));

it("安装和卸载成功后使会话配置失效，市场刷新及失败的安装不影响会话授权", async () => {
  registerPluginCatalogIpc();
  const run = (channel: string) => host.handlers.get(channel)!({}, "test");
  const initial = sessionCatalogKey();
  await run(PluginCatalogChannels.pluginMarketRefresh);
  host.catalog.install.mockRejectedValueOnce(new Error("install failed"));
  await expect(run(PluginCatalogChannels.pluginInstall)).rejects.toThrow("install failed");
  expect(sessionCatalogKey()).toBe(initial);
  expect(host.dispose).not.toHaveBeenCalled();
  host.dispose.mockImplementationOnce(() => { expect(sessionCatalogKey()).not.toBe(initial); });
  await run(PluginCatalogChannels.pluginInstall);
  const installed = sessionCatalogKey();
  expect(installed).not.toBe(initial);
  await run(PluginCatalogChannels.pluginUninstall);
  expect(sessionCatalogKey()).not.toBe(installed);
  expect(host.send).toHaveBeenCalledTimes(2);
});

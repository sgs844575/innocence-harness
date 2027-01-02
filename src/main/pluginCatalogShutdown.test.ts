import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createCatalogService, type CatalogService, type GitPort } from "@innocenceharness/harness-plugin-catalog";
import { PluginCatalogChannels as channels, PluginCatalogErrorReasons } from "../shared/pluginCatalogIpc";
import { disposePluginCatalog, registerPluginCatalogIpc } from "./pluginCatalogIpc";
import { hostShutdownGate } from "./shutdown";

const host = vi.hoisted(() => ({
  root: "",
  handlers: new Map<string, (...args: unknown[]) => Promise<unknown>>(),
  inventory: vi.fn(async () => [{ id: "notes", title: "Notes", toggleable: true }]),
  setSettings: vi.fn(),
  checkout: vi.fn<GitPort["checkout"]>(),
  error: vi.fn(),
}));
vi.mock("electron", () => ({
  app: { isPackaged: false },
  ipcMain: { handle: (name: string, callback: never) => host.handlers.set(name, callback) },
  BrowserWindow: { getAllWindows: () => [] },
}));
vi.mock("./logger", () => ({ logger: { error: host.error } }));
vi.mock("./harnessGlue", () => ({
  getPluginInventory: host.inventory, setHarnessSettings: host.setSettings,
  disposeLspRuntime: vi.fn(), getHarnessSettings: vi.fn(), bootPaths: vi.fn(),
}));
vi.mock("./appDataRoot", () => ({ appDataRoot: () => host.root }));
vi.mock("./testOverrides", () => ({ currentTestOverrides: () => ({}) }));
vi.mock("./pluginBoot/compose", () => ({ defaultUserPluginRoot: () => path.join(host.root, "plugins") }));
vi.mock("./skillValidationHost", () => ({ createSkillValidationHost: () => ({ environmentSnapshot: async () => ({ all: [], byPlugin: {} }) }) }));
vi.mock("@innocenceharness/harness-plugin-catalog", () => ({ createCatalogService: vi.fn() }));

const invoke = async (channel: string, ...args: unknown[]) => host.handlers.get(channel)!({}, ...args);
const unavailable = PluginCatalogErrorReasons.sourceUnavailable;
function latch() {
  let release!: () => void;
  const ready = new Promise<void>(resolve => { release = resolve; });
  return { ready, release };
}

async function register(sync = false) {
  const real = await vi.importActual<typeof import("@innocenceharness/harness-plugin-catalog")>("@innocenceharness/harness-plugin-catalog");
  let service!: CatalogService;
  vi.mocked(createCatalogService).mockImplementationOnce(ports => {
    service = real.createCatalogService({
      ...ports, git: { checkout: host.checkout },
      defaultMarkets: sync ? [{ title: "Sample", source: { url: "https://example.org/catalog.git" } }] : [],
    });
    return service;
  });
  registerPluginCatalogIpc();
  return service;
}

beforeEach(async () => {
  vi.clearAllMocks();
  host.root = await mkdtemp(path.join(tmpdir(), "catalog-close-"));
});
afterEach(async () => {
  await disposePluginCatalog();
  host.handlers.clear();
  await rm(host.root, { recursive: true, force: true });
});

it("已排在市场同步之后的快照和关停后请求均明确不可用，退出取消不记作读取失败", async () => {
  const started = latch(), queued = latch();
  host.checkout.mockImplementationOnce((_source, _dest, signal) => new Promise((_resolve, reject) => {
    signal.addEventListener("abort", () => reject(new Error("cancelled")), { once: true });
    started.release();
  }));
  const service = await register(true);
  const dispose = vi.spyOn(service, "dispose");
  await expect(invoke(channels.pluginCatalogSnapshot)).resolves.toMatchObject({ markets: [{ syncing: true }] });
  await started.ready;
  const snapshot = service.snapshot;
  const reads = vi.spyOn(service, "snapshot").mockImplementation(() => {
    const result = snapshot();
    queued.release();
    return result;
  });
  const poll = invoke(channels.pluginCatalogSnapshot);
  await queued.ready;
  const closing = disposePluginCatalog();
  await Promise.all([
    closing, disposePluginCatalog(),
    expect(poll).rejects.toThrow(unavailable),
    expect(invoke(channels.pluginCatalogSnapshot, true)).rejects.toThrow(unavailable),
  ]);
  await expect(invoke(channels.pluginCatalogSnapshot)).rejects.toThrow(unavailable);
  expect(host.error).not.toHaveBeenCalled();
  expect(reads).toHaveBeenCalledOnce();
  expect(dispose).toHaveBeenCalledOnce();
  expect(host.checkout.mock.calls[0]![2].aborted).toBe(true);
  expect(await readdir(path.join(host.root, "plugin-catalog", "staging"))).toEqual([]);
});

it("退出后既不能读到缓存也不能通过开关写入设置，不重新创建服务", async () => {
  await register();
  await expect(invoke(channels.pluginCatalogSnapshot)).resolves.toMatchObject({ inventory: [{ id: "notes" }] });
  await disposePluginCatalog();
  await expect(invoke(channels.pluginCatalogSnapshot)).rejects.toThrow(unavailable);
  await expect(invoke(channels.pluginSetEnabled, "notes", false)).rejects.toThrow(unavailable);
  expect(host.inventory).toHaveBeenCalledOnce();
  expect(host.setSettings).not.toHaveBeenCalled();
  expect(createCatalogService).toHaveBeenCalledOnce();
  expect(host.error).not.toHaveBeenCalled();
});

it("宿主开始退出后，不再接受新的预览或刚刚完成清单核对的开关操作", async () => {
  const service = await register();
  const preview = vi.spyOn(service, "preview");
  const gate = vi.spyOn(hostShutdownGate, "isShuttingDown").mockReturnValue(false);
  const started = latch(), finish = latch();
  host.inventory.mockImplementationOnce(async () => {
    started.release();
    await finish.ready;
    return [{ id: "notes", title: "Notes", toggleable: true }];
  });
  try {
    const toggle = invoke(channels.pluginSetEnabled, "notes", false);
    await started.ready;
    gate.mockReturnValue(true);
    finish.release();
    await expect(toggle).rejects.toThrow(unavailable);
    await expect(invoke(channels.pluginPreview, { url: "https://example.org/plugin.git" })).rejects.toThrow(unavailable);
    expect(host.setSettings).not.toHaveBeenCalled();
    expect(preview).not.toHaveBeenCalled();
    expect(host.error).not.toHaveBeenCalled();
  } finally { gate.mockRestore(); }
});

it("运行时即使收到相同异常也按原分类脱敏记录，设置写入失败仍透传", async () => {
  const service = await register();
  vi.spyOn(service, "snapshot").mockRejectedValueOnce(new Error("Plugin service is closed."));
  await expect(invoke(channels.pluginCatalogSnapshot)).rejects.toThrow(unavailable);
  expect(host.error).toHaveBeenCalledExactlyOnceWith("plugin snapshot failed: Plugin service is closed.");
  host.setSettings.mockRejectedValueOnce(new Error("Could not save settings"));
  await expect(invoke(channels.pluginSetEnabled, "notes", false)).rejects.toThrow("Could not save settings");
});

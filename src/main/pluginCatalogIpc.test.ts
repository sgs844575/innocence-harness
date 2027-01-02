import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { PluginCatalogChannels, PluginCatalogErrorReasons } from "../shared/pluginCatalogIpc";
import { createCatalogService } from "@innocenceharness/harness-plugin-catalog";
import { registerPluginCatalogIpc } from "./pluginCatalogIpc";
import { sessionCatalogKey } from "./sessionCatalogRevision";

const host = vi.hoisted(() => ({
  handlers: new Map<string, (...args: unknown[]) => Promise<void>>(),
  createValidation: vi.fn(),
  inventory: vi.fn(async () => [{ id: "mcp", title: "Services", state: "active" }]),
  appData: "",
  plugins: "",
  catalog: { install: vi.fn(), uninstall: vi.fn(), refreshMarket: vi.fn(), snapshot: vi.fn(async () => ({ markets: [], installed: [] })) },
  dispose: vi.fn<() => Promise<void>>(async () => undefined),
  send: vi.fn(),
}));

vi.mock("electron", () => ({
  app: { isPackaged: false },
  ipcMain: { handle: (channel: string, callback: (...args: unknown[]) => Promise<void>) => host.handlers.set(channel, callback) },
  BrowserWindow: { getAllWindows: () => [{ webContents: { send: host.send } }] },
}));
vi.mock("@innocenceharness/harness-plugin-catalog", async importOriginal => {
  const actual = await importOriginal<typeof import("@innocenceharness/harness-plugin-catalog")>();
  return { ...actual, createCatalogService: vi.fn(() => ({ ...host.catalog, dispose: host.dispose })) };
});
vi.mock("./logger", () => ({ logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn() } }));
vi.mock("./skillValidationHost", async importOriginal => {
  const actual = await importOriginal<typeof import("./skillValidationHost")>();
  return { ...actual, createSkillValidationHost: host.createValidation.mockImplementation(actual.createSkillValidationHost) };
});
vi.mock("./harnessGlue", () => ({
  getPluginInventory: host.inventory, setHarnessSettings: vi.fn(), disposeLspRuntime: host.dispose,
  getHarnessSettings: vi.fn(() => ({ workspaceRoot: "" })), bootPaths: vi.fn(() => ({ builtinRoot: "/builtin" })),
}));
vi.mock("./pluginBoot/compose", () => ({ defaultUserPluginRoot: vi.fn(() => host.plugins) }));
vi.mock("./appDataRoot", async importOriginal => {
  const actual = await importOriginal<typeof import("./appDataRoot")>();
  return { ...actual, appDataRoot: vi.fn(() => host.appData) };
});
vi.mock("./testOverrides", () => ({ currentTestOverrides: vi.fn(() => ({})) }));

it("市场预览从生产应用数据根读取用户技能及命令", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "catalog-host-"));
  host.appData = path.join(root, "app-data");
  host.plugins = path.join(root, "plugins");
  const plugin = path.join(host.plugins, "installed-docs");
  mkdirSync(path.join(plugin, "skills", "doc-check"), { recursive: true });
  writeFileSync(path.join(plugin, "plugin.json"), JSON.stringify({ name: "docs" }), "utf8");
  writeFileSync(path.join(plugin, "skills", "doc-check", "SKILL.md"), "---\nname: doc-check\ndescription: Document checks\n---\nBody", "utf8");
  mkdirSync(path.join(host.appData, "skills", "user-review"), { recursive: true });
  writeFileSync(path.join(host.appData, "skills", "user-review", "SKILL.md"), "---\nname: user-review\ndescription: User skill\n---\nBody", "utf8");
  mkdirSync(path.join(host.appData, "commands"), { recursive: true });
  writeFileSync(path.join(host.appData, "commands", "notes.md"), "---\nname: notes\ndescription: User command\n---\nBody", "utf8");
  mkdirSync(host.appData, { recursive: true });
  writeFileSync(path.join(host.appData, "config.json"), JSON.stringify({ mcpServers: { "auth-service": { command: "unused" } } }), "utf8");
  host.inventory.mockResolvedValue([
    { id: "mcp", title: "Services", state: "active" },
    { id: "installed-docs", title: "Docs", state: "active" },
  ]);
  try {
    registerPluginCatalogIpc();
    const validationPorts = host.createValidation.mock.calls[0]?.[0] as { userDataRoot(): string };
    expect(validationPorts.userDataRoot()).toBe(host.appData);
    const validation = host.createValidation.mock.results[0]?.value as { report(): Promise<{ rows: Array<Record<string, unknown>> }> };
    const report = await validation.report();
    expect(report.rows.find((row) => row.id === "user:user-review/SKILL.md")).toMatchObject({ source: "user", state: "active" });
    expect(report.rows.find((row) => row.id === "user-command:notes.md")).toMatchObject({ source: "command", state: "active" });
    expect(report.rows.find((row) => row.id === "plugin:installed-docs:skills/doc-check/SKILL.md")).toMatchObject({ source: "plugin", state: "active" });
    const catalogPorts = vi.mocked(createCatalogService).mock.calls[0]?.[0];
  expect(catalogPorts?.environmentSkillSnapshot).toBeTypeOf("function");
  const environment = await catalogPorts!.environmentSkillSnapshot!();
  expect(environment.all).toEqual(expect.arrayContaining(["user-review", "notes"]));
  expect(environment.byPlugin["installed-docs"]).not.toContain("doc-check");
  expect(environment.byPlugin["installed-docs"]).toEqual(expect.arrayContaining(["user-review", "notes"]));
  const environmentSkillNames = catalogPorts!.environmentSkillNames!;
    await expect(environmentSkillNames()).resolves.toEqual(expect.arrayContaining(["doc-check", "user-review", "notes"]));
    const excluded = await environmentSkillNames("installed-docs");
    expect(excluded).not.toContain("doc-check");
    expect(excluded).toEqual(expect.arrayContaining(["user-review", "notes"]));
    expect(await environmentSkillNames("unknown-plugin")).toEqual(await environmentSkillNames());
  } finally {
    host.appData = "";
    rmSync(root, { recursive: true, force: true });
  }
});

it("安装和卸载成功后使会话配置失效，市场刷新及失败的安装不影响会话授权", async () => {
  registerPluginCatalogIpc();
  expect(vi.mocked(createCatalogService).mock.calls[0]?.[0].environmentSkillNames).toBeTypeOf("function");
  const names = await vi.mocked(createCatalogService).mock.calls[0]?.[0].environmentSkillNames!();
  expect(names).toContain("code-review");
  const run = (channel: string) => host.handlers.get(channel)!({}, "test");
  const initial = sessionCatalogKey();
  await run(PluginCatalogChannels.pluginMarketRefresh);
  host.catalog.install.mockRejectedValueOnce(new Error("install failed"));
  await expect(run(PluginCatalogChannels.pluginInstall)).rejects.toThrow(PluginCatalogErrorReasons.updatePreserved);
  expect(sessionCatalogKey()).toBe(initial);
  expect(host.dispose).not.toHaveBeenCalled();
  host.dispose.mockImplementationOnce(async () => { expect(sessionCatalogKey()).not.toBe(initial); });
  await run(PluginCatalogChannels.pluginInstall);
  const installed = sessionCatalogKey();
  expect(installed).not.toBe(initial);
  await run(PluginCatalogChannels.pluginUninstall);
  expect(sessionCatalogKey()).not.toBe(installed);
  expect(host.send).toHaveBeenCalledTimes(2);
});

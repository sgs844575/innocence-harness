// QA 独立验证（G-17 · 第二轮）：按生产形状走真实 IPC 注册——应用数据根内含
// skills/ 与 commands/，经 registerSkillSettingsIpc + registerPluginCatalogIpc
// 与 electron mock 接线（不手拼校验根）。钉住：
//  F-2 用户技能/命令行出现在报表，环境名含用户技能；
//  F-1 安装 → snapshot 可加载未阻断 → 替换 preview 可安装 → 停用 → 卸载
//      （副本移除、plugin-data 保留）；同名胜者来自项目时仍报 name-collision；
//      端口契约：names() 含自身、names(id) 排除自身、names(未知 id) 等于 names()；
//  F-8 auth-service/jwt-server/key-server/token-api 声明服务 → unverified；
//  F-9 一次收集只扫一遍磁盘、读一遍清单与声明。
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { cp, mkdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { initAppDataRoot } from "./appDataRoot";

const mocks = vi.hoisted(() => ({
  handlers: new Map<string, (...args: unknown[]) => Promise<unknown>>(),
  inventory: vi.fn(async () => [] as { id: string; title: string; state: string; core: boolean; client: boolean; toggleable: boolean; via: string }[]),
  settings: { current: { workspaceRoot: "" } as Record<string, unknown> },
  setSettings: vi.fn(),
  appData: "",
  plugins: "",
  builtin: "",
  send: vi.fn(),
}));

vi.mock("electron", () => ({
  app: { isPackaged: false },
  ipcMain: { handle: (channel: string, handler: never) => mocks.handlers.set(channel, handler) },
  BrowserWindow: { getAllWindows: () => [{ webContents: { send: mocks.send } }] },
}));
vi.mock("./sessions", () => ({ listSessions: () => [] }));
vi.mock("./logger", () => ({ logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn() } }));
vi.mock("./harnessGlue", () => ({
  getHarnessSettings: () => mocks.settings.current,
  getPluginInventory: mocks.inventory,
  setHarnessSettings: mocks.setSettings,
  disposeLspRuntime: vi.fn(async () => undefined),
  bootPaths: () => ({ builtinRoot: mocks.builtin }),
}));
vi.mock("./pluginBoot/compose", () => ({ defaultUserPluginRoot: () => mocks.plugins }));
vi.mock("./testOverrides", () => ({ currentTestOverrides: () => ({}) }));
vi.mock("./skillDiscovery", () => ({ discoverExternalSkills: async () => [] }));
// 离线确定性：不触发真实默认市场同步。
vi.mock("./defaultPluginMarkets", () => ({ defaultPluginMarkets: [] }));
// 记录端口但委托真实实现：快照/预览/安装/卸载全部走真服务。
vi.mock("@innocenceharness/harness-plugin-catalog", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@innocenceharness/harness-plugin-catalog")>();
  return { ...actual, createCatalogService: vi.fn((ports: Parameters<typeof actual.createCatalogService>[0]) => actual.createCatalogService(ports)) };
});

import { registerSkillSettingsIpc } from "./skillSettingsIpc";
import { registerPluginCatalogIpc, disposePluginCatalog } from "./pluginCatalogIpc";
import { createCatalogService, gitPort } from "@innocenceharness/harness-plugin-catalog";
import { PluginCatalogChannels } from "../shared/pluginCatalogIpc";

let fixtureRoot = "";
let repo = "";
beforeAll(() => {
  fixtureRoot = mkdtempSync(path.join(tmpdir(), "skill-import-prod-"));
  mocks.appData = path.join(fixtureRoot, "app-data");
  mocks.plugins = path.join(fixtureRoot, "plugins");
  mocks.builtin = path.join(fixtureRoot, "builtin");
  repo = path.join(fixtureRoot, "repo");
  initAppDataRoot(mocks.appData);
});
afterAll(async () => { await disposePluginCatalog(); rmSync(fixtureRoot, { recursive: true, force: true }); });
beforeEach(async () => {
  await disposePluginCatalog();
  mocks.handlers.clear();
  mocks.inventory.mockReset();
  mocks.inventory.mockResolvedValue([]);
  mocks.setSettings.mockReset();
  mocks.settings.current = { workspaceRoot: path.join(fixtureRoot, "workspace") };
  vi.restoreAllMocks();
});

const skill = (dir: string, name: string, extra = "") => {
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, "SKILL.md"), `---\nname: ${name}\ndescription: ${name} description\n${extra}---\n\nBody.`, "utf8");
};
const entry = (id: string, state: string) => ({ id, title: id, state, core: false, client: false, toggleable: true, via: "default" });
const run = (channel: string, ...args: unknown[]) => mocks.handlers.get(channel)!({}, ...args);
const fakeCheckout = () => vi.spyOn(gitPort, "checkout").mockImplementation(async (_source, destination) => {
  await cp(repo, destination, { recursive: true });
  return "a".repeat(40);
});

it("F-2/F-8: the validate handler reports production user roots and classifies the four declared service names unverified", async () => {
  skill(path.join(mocks.appData, "skills", "user-review"), "user-review",
    "allowed-tools: mcp__auth-service__lookup, jwt-server / lookup, key-server / lookup, token-api / lookup, mcp__unknown__lookup\n");
  mkdirSync(path.join(mocks.appData, "commands"), { recursive: true });
  writeFileSync(path.join(mocks.appData, "commands", "notes.md"), "---\nname: notes\ndescription: User command\n---\nBody", "utf8");
  writeFileSync(path.join(mocks.appData, "config.json"), JSON.stringify({ mcpServers: {
    "auth-service": { command: "unused" }, "jwt-server": { command: "unused" },
    "key-server": { command: "unused" }, "token-api": { command: "unused" },
  } }), "utf8");
  mocks.inventory.mockResolvedValue([entry("mcp", "active")]);
  registerSkillSettingsIpc();
  const report = await run("skill-settings:validate", mocks.settings.current.workspaceRoot) as { rows: Array<Record<string, unknown>> };
  expect(report.rows.find((row) => row.id === "user:user-review/SKILL.md")).toMatchObject({
    source: "user", state: "active", managedId: "user-review",
    allowedTools: [
      { name: "mcp__auth-service__lookup", availability: "unverified" },
      { name: "jwt-server / lookup", availability: "unverified" },
      { name: "key-server / lookup", availability: "unverified" },
      { name: "token-api / lookup", availability: "unverified" },
      { name: "mcp__unknown__lookup", availability: "missing" },
    ],
  });
  expect(report.rows.find((row) => row.id === "user-command:notes.md")).toMatchObject({ source: "command", state: "active" });
});

it("F-1/F-9: full install loop through the real IPC wiring with production roots", async () => {
  const workspace = path.join(fixtureRoot, "workspace");
  mocks.settings.current = { workspaceRoot: workspace };
  skill(path.join(mocks.appData, "skills", "user-review"), "user-review");
  mkdirSync(path.join(mocks.appData, "commands"), { recursive: true });
  writeFileSync(path.join(mocks.appData, "commands", "notes.md"), "---\nname: notes\ndescription: User command\n---\nBody", "utf8");
  await mkdir(repo, { recursive: true });
  await writeFile(path.join(repo, "plugin.json"), JSON.stringify({ name: "docs", version: "1.0.0", skills: "skills" }), "utf8");
  await mkdir(path.join(repo, "skills", "doc-check"), { recursive: true });
  await writeFile(path.join(repo, "skills", "doc-check", "SKILL.md"), "---\nname: doc-check\ndescription: Document checks\n---\nDoc body.", "utf8");
  mocks.inventory.mockResolvedValue([entry("mcp", "active")]);
  fakeCheckout();
  registerSkillSettingsIpc();
  registerPluginCatalogIpc();

  const ports = vi.mocked(createCatalogService).mock.calls.at(-1)?.[0];
  const names = ports!.environmentSkillNames!;
  // 端口契约（编排者裁定）：未给 id 含全部生效名；用户技能在内（F-2）。
  const before = await names();
  expect(before).toEqual(expect.arrayContaining(["user-review", "notes"]));
  expect(before).not.toContain("doc-check");

  const diskScan = vi.spyOn(await import("@innocenceharness/plugin-skills"), "scanSkillDiagnostics");
  const preview = await run(PluginCatalogChannels.pluginPreview, { url: "https://git.example.org/team/docs.git" }) as { id: string; token: string; installable: boolean; loadable?: { invocation?: string }[]; skipped?: unknown[]; replacing: boolean };
  expect(preview).toMatchObject({ installable: true, replacing: false });
  expect(preview.loadable?.map((c) => c.invocation)).toEqual(["/doc-check"]);
  expect(preview.skipped).toEqual([]);
  await run(PluginCatalogChannels.pluginInstall, preview.token);

  // 安装后清单含该插件（生产由磁盘扫描派生；此处以清单投影模拟）。
  mocks.inventory.mockResolvedValue([entry("mcp", "active"), entry(preview.id, "active")]);
  const afterInstall = await names();
  expect(afterInstall).toContain("doc-check");
  expect(await names(preview.id)).not.toContain("doc-check");
  expect(await names(preview.id)).toEqual(expect.arrayContaining(["user-review", "notes"]));
  expect(await names("unknown-plugin")).toEqual(afterInstall);

  // F-9：一次端口调用 = 一次收集 = 一次磁盘扫描 + 一次清单读取。
  diskScan.mockClear();
  mocks.inventory.mockClear();
  await names();
  expect(diskScan).toHaveBeenCalledTimes(1);
  expect(mocks.inventory).toHaveBeenCalledTimes(1);
  diskScan.mockClear();
  await names(preview.id);
  expect(diskScan).toHaveBeenCalledTimes(1);

  // snapshot：已安装副本可加载、未阻断、无自冲突跳过。
  const snapshot = await run(PluginCatalogChannels.pluginCatalogSnapshot, true) as { installed: Array<Record<string, unknown>> };
  const installed = snapshot.installed.find((row) => row.id === preview.id)!;
  expect(installed).toMatchObject({ installable: true, components: ["skills"] });
  expect(installed.blocked).toBeUndefined();
  expect((installed.loadable as { invocation?: string }[]).map((c) => c.invocation)).toEqual(["/doc-check"]);
  expect(installed.skipped).toEqual([]);

  // 替换预览仍可安装（更新不被自冲突禁用）。
  await writeFile(path.join(repo, "plugin.json"), JSON.stringify({ name: "docs", version: "2.0.0", skills: "skills" }), "utf8");
  const replacement = await run(PluginCatalogChannels.pluginPreview, { url: "https://git.example.org/team/docs.git" }) as { replacing: boolean; installable: boolean; token: string; skipped?: unknown[] };
  expect(replacement).toMatchObject({ replacing: true, installable: true });
  expect(replacement.skipped).toEqual([]);
  await run(PluginCatalogChannels.pluginInstall, replacement.token);

  // 停用：开关写入设置；清单停用后环境名与报表不再含该贡献。
  await run(PluginCatalogChannels.pluginSetEnabled, preview.id, false);
  expect(mocks.setSettings).toHaveBeenCalledWith({ pluginToggleChanges: { [preview.id]: false } });
  mocks.inventory.mockResolvedValue([entry("mcp", "active"), entry(preview.id, "disabled-by-config")]);
  expect(await names()).not.toContain("doc-check");
  const disabledReport = await run("skill-settings:validate", workspace) as { rows: Array<Record<string, unknown>> };
  expect(disabledReport.rows.find((row) => row.pluginId === preview.id)).toMatchObject({ state: "disabled", enabled: false });

  // 卸载：副本移除、plugin-data 保留、报表不再含该插件行。
  const dataDir = path.join(mocks.appData, "plugin-data", preview.id);
  mkdirSync(dataDir, { recursive: true });
  writeFileSync(path.join(dataDir, "state.json"), JSON.stringify({ retained: true }), "utf8");
  mocks.inventory.mockResolvedValue([entry("mcp", "active")]);
  await run(PluginCatalogChannels.pluginUninstall, preview.id);
  const after = await run(PluginCatalogChannels.pluginCatalogSnapshot, true) as { installed: Array<Record<string, unknown>> };
  expect(after.installed.some((row) => row.id === preview.id)).toBe(false);
  expect(JSON.parse(await readFile(path.join(dataDir, "state.json"), "utf8"))).toEqual({ retained: true });
  const finalReport = await run("skill-settings:validate", workspace) as { rows: Array<Record<string, unknown>> };
  expect(finalReport.rows.some((row) => row.pluginId === preview.id)).toBe(false);
  expect(await names()).not.toContain("doc-check");
});

it("F-1: a same-name project skill still yields name-collision for the installed copy", async () => {
  const workspace = path.join(fixtureRoot, "workspace");
  mocks.settings.current = { workspaceRoot: workspace };
  skill(path.join(workspace, ".innocence", "skills", "doc-check"), "doc-check");
  await mkdir(repo, { recursive: true });
  await writeFile(path.join(repo, "plugin.json"), JSON.stringify({ name: "docs", skills: "skills" }), "utf8");
  await mkdir(path.join(repo, "skills", "doc-check"), { recursive: true });
  await writeFile(path.join(repo, "skills", "doc-check", "SKILL.md"), "---\nname: doc-check\ndescription: Document checks\n---\nDoc body.", "utf8");
  await mkdir(path.join(repo, "skills", "unique"), { recursive: true });
  await writeFile(path.join(repo, "skills", "unique", "SKILL.md"), "---\nname: unique\ndescription: Unique skill\n---\nUnique body.", "utf8");
  fakeCheckout();
  registerPluginCatalogIpc();
  const preview = await run(PluginCatalogChannels.pluginPreview, { url: "https://git.example.org/team/docs.git" }) as { id: string; token: string; skipped?: { file?: string; reason?: string }[] };
  // 项目同名胜者：预览即报该件冲突，另一件可加载。
  expect(preview.skipped).toEqual([{ kind: "skill", file: "skills/doc-check/SKILL.md", reason: "name-collision" }]);
  await run(PluginCatalogChannels.pluginInstall, preview.token);
  mocks.inventory.mockResolvedValue([entry(preview.id, "active")]);
  const snapshot = await run(PluginCatalogChannels.pluginCatalogSnapshot, true) as { installed: Array<Record<string, unknown>> };
  const installed = snapshot.installed.find((row) => row.id === preview.id)!;
  expect(installed.skipped).toEqual([{ kind: "skill", file: "skills/doc-check/SKILL.md", reason: "name-collision" }]);
  expect((installed.loadable as { invocation?: string }[]).map((c) => c.invocation)).toEqual(["/unique"]);
  expect(installed.installable).toBe(true);
  const names = vi.mocked(createCatalogService).mock.calls.at(-1)?.[0].environmentSkillNames!;
  expect(await names()).toContain("doc-check");
  expect(await names(preview.id)).toContain("doc-check");
});

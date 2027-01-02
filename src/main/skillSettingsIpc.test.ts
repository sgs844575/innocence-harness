import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { initAppDataRoot } from "./appDataRoot";
const mocks = vi.hoisted(() => ({
  handlers: new Map<string, (...args: unknown[]) => Promise<unknown>>(),
  discover: vi.fn(),
  copy: vi.fn(),
  sessions: vi.fn((): { workspaceRoot: string }[] => []),
  inventory: vi.fn(async () => [] as { id: string; title: string; state: string }[]),
  settings: { current: { workspaceRoot: "/project" } as { workspaceRoot: string; externalSkillDiscovery?: boolean; pluginToggles?: Record<string, boolean>; computerEnabled?: boolean } },
}));
vi.mock("electron", () => ({ app: { isPackaged: false }, ipcMain: { handle: (channel: string, handler: never) => mocks.handlers.set(channel, handler) } }));
vi.mock("./sessions", () => ({ listSessions: mocks.sessions }));
vi.mock("./harnessGlue", () => ({
  getHarnessSettings: () => mocks.settings.current,
  getPluginInventory: mocks.inventory,
  bootPaths: () => ({ builtinRoot: path.join(fixtureRoot, "builtin") }),
}));
vi.mock("./pluginBoot/compose", () => ({ defaultUserPluginRoot: () => path.join(fixtureRoot, "plugins") }));
vi.mock("./testOverrides", () => ({ currentTestOverrides: () => ({}) }));
vi.mock("./skillDiscovery", () => ({ discoverExternalSkills: mocks.discover }));
vi.mock("@innocenceharness/plugin-skills/management", () => ({ listManagedSkills: async () => [], setSkillEnabled: vi.fn(), removeManagedSkill: vi.fn(), copyManagedSkill: mocks.copy }));
import { registerSkillSettingsIpc } from "./skillSettingsIpc";

let fixtureRoot = "";
let appData = "";
beforeAll(() => {
  fixtureRoot = mkdtempSync(path.join(tmpdir(), "skill-plugins-"));
  appData = path.join(fixtureRoot, "app-data");
  initAppDataRoot(appData);
  // 激活插件的技能贡献；停用插件的技能必须不出现。
  const skillDir = path.join(fixtureRoot, "plugins", "team-x", "skills", "review-kit");
  mkdirSync(skillDir, { recursive: true });
  writeFileSync(path.join(skillDir, "SKILL.md"), "---\nname: review-kit\ndescription: Review helpers for teams\n---\n\nBody.", "utf8");
  const hiddenDir = path.join(fixtureRoot, "plugins", "off", "skills", "hidden");
  mkdirSync(hiddenDir, { recursive: true });
  writeFileSync(path.join(hiddenDir, "SKILL.md"), "---\nname: hidden\ndescription: Hidden skill\n---\n\nBody.", "utf8");
});
afterAll(() => {
  rmSync(fixtureRoot, { recursive: true, force: true });
});
beforeEach(() => {
  mocks.handlers.clear();
  mocks.discover.mockReset();
  mocks.copy.mockReset();
  mocks.sessions.mockReset();
  mocks.inventory.mockReset();
  mocks.inventory.mockResolvedValue([]);
  mocks.settings.current = { workspaceRoot: "/project" };
  registerSkillSettingsIpc();
});
it("validates the selected workspace with the same managed-root guard and sanitized rows", async () => {
  const projectRoot = path.join(fixtureRoot, "workspace");
  const managedRoot = path.join(projectRoot, ".innocence", "skills");
  const skillDir = path.join(managedRoot, "review");
  mkdirSync(skillDir, { recursive: true });
  writeFileSync(path.join(skillDir, "SKILL.md"), "---\nname: review\ndescription: Review token=private\ncompatibility: ${PRIVATE}\nallowed-tools: Read\n---\nBody", "utf8");
  mocks.settings.current.workspaceRoot = projectRoot;
  mocks.inventory.mockResolvedValue([{ id: "fs", title: "Files", state: "active" }]);
  expect(mocks.settings.current.workspaceRoot).toBe(projectRoot);
  const report = await mocks.handlers.get("skill-settings:validate")!(null, projectRoot) as { rows: Array<Record<string, unknown>> };
  expect(report.rows.find((row) => row.id === "project:review/SKILL.md")).toMatchObject({ name: "review", managedId: "review", state: "active" });
  expect(JSON.stringify(report)).not.toMatch(/token=private|\$\{PRIVATE}/);
  await expect(mocks.handlers.get("skill-settings:validate")!(null, projectRoot)).resolves.toBeDefined();
  await expect(mocks.handlers.get("skill-settings:validate")!(null, "/unknown")).rejects.toThrow("Unknown skill workspace");
  mocks.inventory.mockRejectedValueOnce(new Error("boot unavailable"));
  const degraded = await mocks.handlers.get("skill-settings:validate")!(null, projectRoot) as { rows: Array<Record<string, unknown>> };
  expect(degraded.rows.some((row) => row.id === "project:review/SKILL.md")).toBe(true);
  expect(degraded.rows.some((row) => row.source === "plugin")).toBe(false);
});

it("按所选会话的工作区读取校验和分组清单，损坏清单不影响后续插件", async () => {
  const selected = path.join(fixtureRoot, "other-workspace");
  mocks.settings.current.workspaceRoot = path.join(fixtureRoot, "default-workspace");
  mocks.sessions.mockReturnValue([{ workspaceRoot: selected }]);
  const plugins = path.join(fixtureRoot, "plugins");
  mkdirSync(path.join(plugins, "damaged"), { recursive: true });
  writeFileSync(path.join(plugins, "damaged", "plugin.json"), "{", "utf8");
  const group = path.join(plugins, "working");
  const skill = path.join(group, "skills", "local-helper");
  mkdirSync(skill, { recursive: true });
  writeFileSync(path.join(group, "plugin.json"), JSON.stringify({ name: "working" }), "utf8");
  writeFileSync(path.join(skill, "SKILL.md"), "---\nname: local-helper\ndescription: Local helper\n---\nBody", "utf8");
  mocks.inventory.mockResolvedValue([
    { id: "damaged", title: "Damaged", state: "active" },
    { id: "working", title: "Working", state: "active" },
  ]);
  const validate = mocks.handlers.get("skill-settings:validate")!;
  const groups = mocks.handlers.get("skill-settings:plugins")!;
  const report = await validate(null, selected) as { rows: Array<Record<string, unknown>> };
  expect(report.rows.filter((row) => row.source === "plugin")).toMatchObject([
    { name: "local-helper", pluginId: "working", state: "active" },
  ]);
  expect(await groups(null, selected)).toEqual([
    { id: "working", title: "Working", skills: [{ name: "local-helper", description: "Local helper" }] },
  ]);
  expect(mocks.inventory.mock.calls).toEqual([[selected], [selected]]);
  await validate(null, null);
  await groups(null, null);
  expect(mocks.inventory.mock.calls.slice(2)).toEqual([
    [mocks.settings.current.workspaceRoot], [mocks.settings.current.workspaceRoot],
  ]);
  expect(() => groups(null, "/unknown")).toThrow("Unknown skill workspace");
  expect(mocks.inventory).toHaveBeenCalledTimes(4);
});

it("validates user skills and commands from the production app-data root", async () => {
  const userSkill = path.join(appData, "skills", "user-review");
  mkdirSync(userSkill, { recursive: true });
  writeFileSync(path.join(userSkill, "SKILL.md"), "---\nname: user-review\ndescription: Code review helper - checks style\nallowed-tools: mcp__auth-service__lookup\n---\nBody", "utf8");
  mkdirSync(path.join(appData, "commands"), { recursive: true });
  writeFileSync(path.join(appData, "commands", "notes.md"), "---\nname: notes\ndescription: User command\n---\nBody", "utf8");
  mkdirSync(appData, { recursive: true });
  writeFileSync(path.join(appData, "config.json"), JSON.stringify({ mcpServers: { "auth-service": { command: "unused" } } }), "utf8");
  mocks.inventory.mockResolvedValue([{ id: "mcp", title: "Services", state: "active" }]);
  const report = await mocks.handlers.get("skill-settings:validate")!(null, "/project") as { rows: Array<Record<string, unknown>> };
  expect(report.rows.find((row) => row.id === "user:user-review/SKILL.md")).toMatchObject({
    source: "user", state: "active", description: "Code review helper - checks style",
    allowedTools: [{ name: "mcp__auth-service__lookup", availability: "unverified" }],
  });
  expect(report.rows.find((row) => row.id === "user-command:notes.md")).toMatchObject({ source: "command", state: "active" });
});

it("offers user skills for project imports and writes only to the selected destination", async () => {
  const skill = { name: "sample", sourceDir: "/external/sample", description: "Sample", origin: "external", imported: false };
  mocks.discover.mockImplementation(async (root?: string) => root ? [] : [skill]);
  expect(await mocks.handlers.get("skill-settings:discover")!(null, "/project")).toEqual([skill]);
  await mocks.handlers.get("skill-settings:import")!(null, "/project", skill.sourceDir);
  expect(mocks.copy).toHaveBeenCalledWith(path.join("/project", ".innocence", "skills"), skill.sourceDir, skill.name);
  await expect(mocks.handlers.get("skill-settings:discover")!(null, "/unknown")).rejects.toThrow("Unknown skill workspace");
});
it("lists plugin-contributed skills as read-only groups from active plugins only", async () => {
  mocks.inventory.mockResolvedValue([
    { id: "team-x", title: "Team X", state: "active" },
    { id: "off", title: "Off", state: "disabled-by-config" },
    { id: "bare", title: "Bare", state: "active" },
  ]);
  const groups = await mocks.handlers.get("skill-settings:plugins")!(null) as { id: string; title: string; skills: { name: string; description: string }[] }[];
  // 停用插件不出现；无技能目录的激活插件不产生空组。
  expect(groups).toEqual([
    { id: "team-x", title: "Team X", skills: [{ name: "review-kit", description: "Review helpers for teams" }] },
  ]);
});

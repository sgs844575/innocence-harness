import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ResolvedSkillRow } from "@innocenceharness/harness-skills";
import type { PluginInventory } from "../shared/ipc";
import type { SkillValidationRow } from "../shared/skillSettingsIpc";
import type { HarnessSettings } from "@innocenceharness/harness-electron";
import { builtinSkills } from "@innocenceharness/plugin-builtin-skills";
import { computerControlSkill } from "@innocenceharness/tools-computer/skill";
import { buildSkillValidationReport, collectSkillValidation, createSkillValidationHost, environmentSkillNames } from "./skillValidationHost";

let root: string;
beforeEach(async () => { root = await fs.mkdtemp(path.join(os.tmpdir(), "skill-validation-")); });
afterEach(async () => { vi.restoreAllMocks(); await fs.rm(root, { recursive: true, force: true }); });

async function skill(dir: string, file: string, name: string, extra = "", description = "Review helpers"): Promise<void> {
  const target = path.join(dir, file);
  await fs.mkdir(path.dirname(target), { recursive: true });
  const optional = extra ? `${extra.replace(/\n$/, "")}\n` : "";
  await fs.writeFile(target, `---\nname: ${name}\ndescription: ${description}\n${optional}---\n\nBody.`, "utf8");
}
function settings(overrides: Partial<HarnessSettings> = {}): HarnessSettings {
  return { workspaceRoot: path.join(root, "workspace"), computerEnabled: false, pluginToggles: {}, ...overrides } as HarnessSettings;
}
type TestContext = Parameters<typeof buildSkillValidationReport>[0] & { scanRoots: NonNullable<Parameters<typeof buildSkillValidationReport>[0]["scanRoots"]> };
function context(overrides: Partial<Parameters<typeof buildSkillValidationReport>[0]> = {}): TestContext {
  return {
    workspaceRoot: path.join(root, "workspace"), userDataRoot: path.join(root, "user"), builtinRoot: path.join(root, "builtin"),
    pluginRoot: path.join(root, "plugins"), settings: settings(), platform: "win32", inventory: [], declaredServices: ["docs"],
    scanRoots: [
      { dir: path.join(root, "workspace", ".innocence", "skills"), source: "project" },
      { dir: path.join(root, "user", "skills"), source: "user" },
      { dir: path.join(root, "workspace", ".innocence", "commands"), source: "command", key: "project-command" },
      { dir: path.join(root, "user", "commands"), source: "command", key: "user-command" },
    ],
    ...overrides,
  };
}

describe("buildSkillValidationReport", () => {
  it("keeps runtime layer order, active and shadowed disk rows, and relative display paths", async () => {
    const c = context();
    await skill(c.scanRoots[0].dir, "review/SKILL.md", "review");
    await skill(c.scanRoots[1].dir, "review/SKILL.md", "review");
    await skill(c.scanRoots[2].dir, "summary.md", "summary");
    await skill(c.scanRoots[3].dir, "summary.md", "summary");
    const report = await buildSkillValidationReport(c);
    expect(report.rows.map((row) => [row.name, row.source, row.state])).toEqual([
      ["review", "project", "active"], ["review", "user", "shadowed"],
      ["summary", "command", "active"], ["summary", "command", "shadowed"],
      ...builtinSkills.map((entry) => [entry.name, "builtin", entry.name === "review" || entry.name === "summary" ? "shadowed" : "active"]),
    ]);
    expect(report.rows.find((row) => row.name === "review" && row.source === "user")?.shadowedBy).toBe("project:review/SKILL.md");
    expect(report.rows.find((row) => row.source === "project")?.managedId).toBe("review");
    expect(report.rows.find((row) => row.id === "user-command:summary.md")?.shadowedBy).toBe("project-command:summary.md");
    expect(report.rows.every((row) => !path.isAbsolute(row.file) && !row.id.includes(root))).toBe(true);
  });

  it("keeps disabled and blocked rows and lets the user copy take over", async () => {
    const c = context();
    await skill(c.scanRoots[0].dir, "review/SKILL.md", "review");
    await fs.writeFile(path.join(c.scanRoots[0].dir, "review", ".disabled"), "", "utf8");
    await skill(c.scanRoots[1].dir, "review/SKILL.md", "review");
    await fs.mkdir(path.join(c.scanRoots[0].dir, "broken"), { recursive: true });
    await fs.writeFile(path.join(c.scanRoots[0].dir, "broken", "SKILL.md"), "---\nname: [\n---\n", "utf8");
    const rows = (await buildSkillValidationReport(c)).rows;
    expect(rows.find((row) => row.id === "project:review/SKILL.md")).toMatchObject({ state: "disabled", managedId: "review" });
    expect(rows.find((row) => row.id === "user:review/SKILL.md")).toMatchObject({ state: "active" });
    expect(rows.find((row) => row.id === "project:broken/SKILL.md")).toMatchObject({ state: "blocked", loadable: false });
  });

  it.each(["inventory", "settings"])("停用磁盘技能时保留四根的只读诊断，调用名不进入环境（%s）", async (source) => {
    const c = context({
      inventory: source === "inventory" ? [{ id: "skills", state: "disabled-by-config" }] as PluginInventory : [],
      settings: settings({ pluginToggles: { skills: source === "inventory" } }),
    });
    const names = ["project-check", "user-check", "project-run", "user-run"];
    for (const [i, scan] of c.scanRoots.entries()) {
      const name = names[i]!;
      await skill(scan.dir, scan.source === "command" ? name + ".md" : name + "/SKILL.md", name);
    }
    const result = await collectSkillValidation(c);
    const disk = result.report.rows.filter((row) => row.source !== "builtin");
    expect(disk.map((row) => row.name)).toEqual(names);
    for (const row of disk) {
      expect(row).toMatchObject({ state: "disabled", enabled: false, loadable: true });
      expect(row.managedId).toBeUndefined();
      expect(result.names()).not.toContain(row.name);
      expect(result.environmentSkillNames).not.toContain(row.name);
    }
    expect(result.names()).toContain(builtinSkills[0].name);
  });

  it("内置技能先于同名插件贡献生效，停用内置层后插件才接管", async () => {
    const c = context();
    const name = builtinSkills[0].name;
    const dir = path.join(c.pluginRoot, "extra");
    await skill(dir, "skills/" + name + "/SKILL.md", name);
    await fs.writeFile(path.join(dir, "plugin.json"), JSON.stringify({ name: "extra" }), "utf8");
    const inventory = [{ id: "builtin-skills", state: "active" }, { id: "extra", state: "active" }] as PluginInventory;
    const report = await buildSkillValidationReport({ ...c, inventory });
    expect(report.rows.filter((row) => row.name === name)).toMatchObject([
      { source: "builtin", state: "active" },
      { source: "plugin", state: "shadowed", shadowedBy: "builtin:" + name },
    ]);
    inventory[0]!.state = "disabled-by-config";
    const fallback = await collectSkillValidation({ ...c, inventory });
    expect(fallback.report.rows.find((row) => row.pluginId === "extra")?.state).toBe("active");
    expect(fallback.names("extra")).not.toContain(name);
  });

  it("无头命令保留文件名且只对不能斜杠调用的名称提示", async () => {
    const c = context({ inventory: [{ id: "extra", state: "active" }] as PluginInventory });
    const dir = path.join(c.pluginRoot, "extra");
    await fs.mkdir(path.join(dir, "commands"), { recursive: true });
    await fs.writeFile(path.join(dir, "plugin.json"), JSON.stringify({ name: "extra" }), "utf8");
    for (const file of ["bare.command.md", "bare-command.md"]) {
      await fs.writeFile(path.join(dir, "commands", file), "Command body", "utf8");
    }
    const { rows } = await buildSkillValidationReport(c);
    expect(rows.find((row) => row.name === "bare.command")).toMatchObject({
      source: "plugin", state: "active", loadable: true,
      diagnostics: [{ code: "invocation-unmatchable", field: "name", severity: "advice" }],
    });
    expect(rows.find((row) => row.name === "bare-command")?.diagnostics).toEqual([]);
  });

  it("按宿主平台及激活清单判定桌面、归档、远程、团队、交互与记忆工具", async () => {
    const owners = ["computer", "archive", "ssh", "team", "ask", "planflow", "memory"];
    const tools = ["make_archive", "remote_shell", "send_message", "ask_user", "plan_submit", "memory_write", "memory_list", "memory_read"];
    const c = context({
      platform: "linux", settings: settings({ computerEnabled: true }),
      inventory: owners.map((id) => ({ id, state: "active" })) as PluginInventory,
    });
    await skill(c.scanRoots[0].dir, "actions.md", "actions", "allowed-tools: computer_click, " + tools.join(", "));
    const report = await buildSkillValidationReport(c);
    expect(report.rows.some((row) => row.name === computerControlSkill.name)).toBe(false);
    expect(report.rows.find((row) => row.name === "actions")?.allowedTools).toEqual([
      { name: "computer_click", availability: "missing" },
      ...tools.map((name) => ({ name, availability: "available" })),
    ]);
    const disabled = await buildSkillValidationReport({
      ...c, inventory: [{ id: "memory", state: "active" }] as PluginInventory,
      settings: settings({ pluginToggles: { memory: false } }),
    });
    expect(disabled.rows.find((row) => row.name === "actions")?.allowedTools)
      .toEqual(["computer_click", ...tools].map((name) => ({ name, availability: "missing" })));
  });

  it("classifies built-in and declared MCP tools without connecting or granting access", async () => {
    const c = context({ inventory: [
      { id: "fs", state: "active" }, { id: "shell", state: "active" }, { id: "subagent", state: "active" },
      { id: "todo", state: "active" }, { id: "web", state: "active" }, { id: "reference", state: "active" },
    ] as PluginInventory });
    await skill(c.scanRoots[1].dir, "tools.md", "tools", "allowed-tools: Read, Bash, Task, TodoWrite, web_fetch, read_reference, mcp__docs__lookup, docs / lookup, missing\ncompatibility: Runs anywhere\n");
    const row = (await buildSkillValidationReport(c)).rows.find((entry) => entry.name === "tools")!;
    expect(row.allowedTools).toEqual([
      { name: "Read", availability: "available" }, { name: "Bash", availability: "available" },
      { name: "Task", availability: "available" }, { name: "TodoWrite", availability: "available" },
      { name: "web_fetch", availability: "available" }, { name: "read_reference", availability: "available" },
      { name: "mcp__docs__lookup", availability: "unverified" }, { name: "docs / lookup", availability: "unverified" },
      { name: "missing", availability: "missing" },
    ]);
    expect(row.compatibility).toBe("Runs anywhere");
  });

  it("lists plugin contributions in inventory order and marks a disabled plugin without letting it win", async () => {
    const dir = path.join(root, "plugins", "team");
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, "plugin.json"), JSON.stringify({ name: "team" }), "utf8");
    await skill(path.join(dir, "skills"), "review/SKILL.md", "review");
    await skill(path.join(dir, "skills"), "plugin-only/SKILL.md", "plugin-only", "compatibility: ${PRIVATE} Bearer abc\n");
    await fs.mkdir(path.join(dir, "commands"), { recursive: true });
    await fs.writeFile(path.join(dir, "commands", "bare.md"), "Bare plugin command body", "utf8");
    const c = context();
    await skill(c.scanRoots[0].dir, "review/SKILL.md", "review");
    const inventory = [{ id: "team", title: "Team", state: "disabled-by-config" }, { id: "bare", title: "Bare", state: "active" }] as PluginInventory;
    const rows = (await buildSkillValidationReport(context({ inventory }))).rows;
    expect(rows.filter((row) => row.source === "plugin").map((row) => [row.name, row.state, row.pluginId]).sort()).toEqual([
      ["bare", "disabled", "team"], ["plugin-only", "disabled", "team"], ["review", "disabled", "team"],
    ]);
    expect(rows.find((row) => row.source === "plugin" && row.name === "plugin-only")?.compatibility).not.toMatch(/\$\{|abc/);
    expect(rows.find((row) => row.source === "project" && row.name === "review")?.state).toBe("active");
    const enabled = await buildSkillValidationReport(context({ inventory: inventory.map((row) => ({ ...row, state: "active" })) }));
    expect(enabled.rows.find((row) => row.name === "plugin-only")?.state).toBe("active");
    expect(enabled.rows.find((row) => row.source === "plugin" && row.name === "review")?.state).toBe("shadowed");
  });

  it("degrades an unavailable inventory to unverified tools without false missing classifications", async () => {
    const c = context();
    await skill(c.scanRoots[1].dir, "review.md", "review", "allowed-tools: Read, docs / lookup\n");
    const inventory = vi.fn(async (): Promise<PluginInventory> => { throw new Error("boot unavailable"); });
    const rows = (await buildSkillValidationReport({ ...c, inventory })).rows;
    expect(inventory).toHaveBeenCalledOnce();
    expect(rows.some((row) => row.source === "plugin")).toBe(false);
    expect(rows.find((row) => row.file === "review.md")?.state).toBe("active");
    expect(rows.some((row) => row.source === "builtin")).toBe(true);
    expect(rows.find((row) => row.file === "review.md")?.allowedTools).toEqual([
      { name: "Read", availability: "unverified" }, { name: "docs / lookup", availability: "unverified" },
    ]);
    expect(rows.find((row) => row.file === "review.md")?.managedId).toBeUndefined();
  });

  it("includes the computer skill and tools only on an active win32 host", async () => {
    const c = context();
    await skill(c.scanRoots[1].dir, "desktop.md", "desktop", "allowed-tools: computer_click, computer_screenshot\n");
    const inventory = [
      { id: "fs", state: "active" }, { id: "shell", state: "active" }, { id: "subagent", state: "active" },
      { id: "todo", state: "active" }, { id: "web", state: "active" }, { id: "reference", state: "active" }, { id: "computer", state: "active" },
    ] as PluginInventory;
    await skill(c.scanRoots[1].dir, "files.md", "files", "allowed-tools: Read\n");
    const report = await buildSkillValidationReport({ ...c, inventory, platform: "win32", settings: settings({ computerEnabled: true }) });
    expect(report.rows.some((row) => row.name === computerControlSkill.name)).toBe(true);
    expect(report.rows.find((row) => row.name === "files")?.allowedTools).toEqual([{ name: "Read", availability: "available" }]);
    expect(report.rows.find((row) => row.name === "desktop")?.allowedTools?.every((tool) => tool.availability === "available")).toBe(true);
    const off = await buildSkillValidationReport({ ...c, inventory, settings: settings({ computerEnabled: false }) });
    expect(off.rows.some((row) => row.name === computerControlSkill.name)).toBe(false);
    expect(off.rows.find((row) => row.name === "desktop")?.allowedTools?.every((tool) => tool.availability === "missing")).toBe(true);
    expect(off.rows.find((row) => row.name === "files")?.allowedTools).toEqual([{ name: "Read", availability: "available" }]);
  });

  it("scans production app-data user roots and reads user MCP declarations from the same root", async () => {
    const c = context({ scanRoots: undefined, declaredServices: undefined, userDataRoot: path.join(root, "app-data") });
    await skill(c.userDataRoot, "skills/user-review/SKILL.md", "user-review", "allowed-tools: mcp__auth-service__lookup, jwt-server / lookup, key-server / lookup, token-api / lookup, mcp__unknown__lookup\ncompatibility: read-only - fast\n", "Code review helper - checks style");
    await fs.mkdir(path.join(c.userDataRoot, "commands"), { recursive: true });
    await fs.writeFile(path.join(c.userDataRoot, "commands", "notes.md"), "---\nname: notes\ndescription: User command\n---\nBody", "utf8");
    await fs.mkdir(c.userDataRoot, { recursive: true });
    await fs.writeFile(path.join(c.userDataRoot, "config.json"), JSON.stringify({ mcpServers: {
      "auth-service": { command: "unused" }, "jwt-server": { command: "unused" },
      "key-server": { command: "unused" }, "token-api": { command: "unused" },
    } }), "utf8");
    const inventory = [{ id: "mcp", state: "active" }] as PluginInventory;
    const mcpServers = await import("@innocenceharness/plugin-mcp/settings");
    const declarations = vi.spyOn(mcpServers, "listMcpServers");
    const collected = await collectSkillValidation({ ...c, inventory });
    expect(declarations).toHaveBeenCalledWith({ directory: c.userDataRoot });
    expect(collected.report.rows.find((row) => row.id === "user:user-review/SKILL.md")).toMatchObject({
      source: "user", state: "active", managedId: "user-review",
      description: "Code review helper - checks style", compatibility: "read-only - fast",
      allowedTools: [
        { name: "mcp__auth-service__lookup", availability: "unverified" },
        { name: "jwt-server / lookup", availability: "unverified" },
        { name: "key-server / lookup", availability: "unverified" },
        { name: "token-api / lookup", availability: "unverified" },
        { name: "mcp__unknown__lookup", availability: "missing" },
      ],
    });
    expect(collected.report.rows.find((row) => row.id === "user-command:notes.md")).toMatchObject({ source: "command", state: "active" });
    expect(collected.environmentSkillNames).toContain("user-review");
    expect(collected.environmentSkillNames).toContain("notes");
  });

  it("derives a report and environment names from one scan and inventory pass", async () => {
    const c = context({ inventory: [{ id: "installed-docs", state: "active" }] as PluginInventory });
    const plugin = path.join(c.pluginRoot, "installed-docs");
    await fs.mkdir(plugin, { recursive: true });
    await fs.writeFile(path.join(plugin, "plugin.json"), JSON.stringify({ name: "docs" }), "utf8");
    await skill(path.join(plugin, "skills"), "doc-check/SKILL.md", "doc-check");
    await skill(c.scanRoots[0].dir, "project-only/SKILL.md", "project-only");
    const collected = await collectSkillValidation(c);
    const diskScan = vi.spyOn(await import("@innocenceharness/plugin-skills"), "scanSkillDiagnostics");
    expect(collected.names()).toEqual(collected.environmentSkillNames);
    expect(collected.names()).toContain("doc-check");
    expect(collected.names("installed-docs")).toContain("project-only");
    expect(collected.names("installed-docs")).not.toContain("doc-check");
    expect(collected.names("unknown-plugin")).toEqual(collected.names());
    expect(diskScan).not.toHaveBeenCalled();
  });

  it("keeps an external same-name winner visible when a plugin contribution is excluded", async () => {
    const c = context({ inventory: [{ id: "installed-docs", state: "active" }] as PluginInventory });
    const plugin = path.join(c.pluginRoot, "installed-docs");
    await fs.mkdir(plugin, { recursive: true });
    await fs.writeFile(path.join(plugin, "plugin.json"), JSON.stringify({ name: "docs" }), "utf8");
    await skill(path.join(plugin, "skills"), "doc-check/SKILL.md", "doc-check");
    await skill(c.scanRoots[0].dir, "doc-check/SKILL.md", "doc-check");
    const collected = await collectSkillValidation(c);
    expect(collected.names("installed-docs")).toContain("doc-check");
    expect(collected.report.rows.find((row) => row.id === "plugin:installed-docs:skills/doc-check/SKILL.md")?.state).toBe("shadowed");
  });

  it("sanitizes package-authored free text and exposes only enabled loadable winners as environment names", async () => {
    const c = context();
    await skill(c.scanRoots[1].dir, "review.md", "review", "compatibility: https://user:secret@example.org/x token=private\n", "Guide ${HOME} and sh -c private");
    await expect(environmentSkillNames(c)).resolves.toEqual(["review", ...builtinSkills.map((entry) => entry.name)]);
    const report = await buildSkillValidationReport(c);
    expect(JSON.stringify(report)).not.toMatch(/user:secret|token=private|\$\{HOME\}|sh -c/);
  });
  it("derives a report and environment names from one scan and inventory pass", async () => {
    const c = context({ scanRoots: undefined, declaredServices: undefined });
    await skill(path.join(c.workspaceRoot, ".innocence", "skills"), "review/SKILL.md", "review");
    await skill(path.join(c.userDataRoot, "skills"), "user-review/SKILL.md", "user-review", "allowed-tools: mcp__auth-service__lookup, jwt-server / lookup, key-server / lookup, token-api / lookup, mcp__unknown__lookup\ncompatibility: read-only - fast\n", "Code review helper - checks style");
    await skill(path.join(c.userDataRoot, "commands"), "notes.md", "notes");
    await fs.mkdir(c.userDataRoot, { recursive: true });
    await fs.writeFile(path.join(c.userDataRoot, "config.json"), JSON.stringify({ mcpServers: {
      "auth-service": { command: "unused" }, "jwt-server": { command: "unused" },
      "key-server": { command: "unused" }, "token-api": { command: "unused" },
    } }), "utf8");
    const inventory = vi.fn(async () => [{ id: "mcp", state: "active" }] as PluginInventory);
    const mcpServers = await import("@innocenceharness/plugin-mcp/settings");
    const bundleServers = await import("@innocenceharness/harness-plugin-catalog");
    const diskScan = vi.spyOn(await import("@innocenceharness/plugin-skills"), "scanSkillDiagnostics");
    const mcpRead = vi.spyOn(mcpServers, "listMcpServers");
    const bundleRead = vi.spyOn(bundleServers, "readBundleServers");
    const bundleManifestRead = vi.spyOn(bundleServers, "bundleManifest");
    const declarations = await import("./skillValidationEnvironment");
    const declarationRead = vi.spyOn(declarations, "declaredMcpServices");
    const collected = await collectSkillValidation({ ...c, inventory });
    expect(collected.names()).toEqual(collected.environmentSkillNames);
    expect(collected.names("unknown")).toEqual(collected.environmentSkillNames);
    expect(diskScan).toHaveBeenCalledOnce();
    expect(inventory).toHaveBeenCalledOnce();
    expect(declarationRead).toHaveBeenCalledOnce();
    expect(mcpRead).toHaveBeenCalledWith({ directory: c.userDataRoot });
    expect(mcpRead).toHaveBeenCalledWith(c.workspaceRoot);
    expect(bundleManifestRead).toHaveBeenCalledTimes(4);
    expect(bundleRead).not.toHaveBeenCalled();
    expect(collected.report.rows.map((row) => row.id)).toEqual(expect.arrayContaining(["project:review/SKILL.md", "user:user-review/SKILL.md", "user-command:notes.md"]));
    expect(collected.report.rows.find((row) => row.id === "user:user-review/SKILL.md")?.allowedTools).toEqual([
      { name: "mcp__auth-service__lookup", availability: "unverified" },
      { name: "jwt-server / lookup", availability: "unverified" },
      { name: "key-server / lookup", availability: "unverified" },
      { name: "token-api / lookup", availability: "unverified" },
      { name: "mcp__unknown__lookup", availability: "missing" },
    ]);
    expect(collected.environmentSkillNames).toEqual(expect.arrayContaining(["review", "user-review", "notes"]));
    const pair = (await collectSkillValidation({ ...c, inventory }));
    expect(diskScan).toHaveBeenCalledTimes(2);
    expect(inventory).toHaveBeenCalledTimes(2);
    expect(declarationRead).toHaveBeenCalledTimes(2);
    expect(mcpRead).toHaveBeenCalledTimes(4);
    expect(bundleManifestRead).toHaveBeenCalledTimes(8);
    expect(bundleRead).not.toHaveBeenCalled();
    expect(pair.report.rows.map((row) => row.id)).toEqual(collected.report.rows.map((row) => row.id));
    expect(pair.environmentSkillNames).toEqual(collected.environmentSkillNames);
  });
});

describe("createSkillValidationHost environment snapshots", () => {
  it("derives every plugin exclusion view from one collected environment", async () => {
    const c = context({ inventory: [{ id: "installed-docs", state: "active" }] as PluginInventory });
    const plugin = path.join(c.pluginRoot, "installed-docs");
    await fs.mkdir(plugin, { recursive: true });
    await fs.writeFile(path.join(plugin, "plugin.json"), JSON.stringify({ name: "docs" }), "utf8");
    await skill(path.join(plugin, "skills"), "doc-check/SKILL.md", "doc-check");
    await skill(c.scanRoots[0].dir, "project-only/SKILL.md", "project-only");
    const inventory = vi.fn(async () => c.inventory as PluginInventory);
    const validation = createSkillValidationHost({
      workspaceRoot: () => c.workspaceRoot, userDataRoot: () => c.userDataRoot, builtinRoot: () => c.builtinRoot,
      pluginRoot: () => c.pluginRoot, settings: () => c.settings, inventory,
    });
    const environment = await validation.environmentSnapshot();
    expect(inventory).toHaveBeenCalledOnce();
    expect(environment.all).toContain("doc-check");
    expect(environment.byPlugin["installed-docs"]).toContain("project-only");
    expect(environment.byPlugin["installed-docs"]).not.toContain("doc-check");
    expect(environment.byPlugin["unknown-plugin"]).toBeUndefined();
  });
});

it("keeps the shared validation row structurally identical to the domain row in both directions", () => {
  const sample: SkillValidationRow = {
    id: "project:review/SKILL.md", name: "review", description: "Review", source: "project",
    file: "review/SKILL.md", enabled: true, loadable: true, state: "active",
    diagnostics: [{ code: "name-too-long", field: "name", severity: "advice", length: 65, limit: 64 }],
    compatibility: "Optional", managedId: "review", allowedTools: [{ name: "Read", availability: "available" }],
  };
  const domain: ResolvedSkillRow = sample;
  const back: SkillValidationRow = domain;
  expect(back).toEqual(sample);
});

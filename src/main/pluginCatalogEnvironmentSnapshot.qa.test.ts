// QA 独立验证（G-17 · 第三轮）：F-15 环境收集在宿主边界的计数与语义钉。
// 与 packages/harness-plugin-catalog/tests/catalog.test.ts 的开发单测不同，
// 本套件经真实生产接线 registerPluginCatalogIpc() → 真 createCatalogService +
// 真 createSkillValidationHost()，在宿主收集边界计数（getPluginInventory /
// scanSkillDiagnostics / 宿主实例的 environmentSnapshot 与 names）：
//  - 三个已安装 bundle：一次 snapshot() = 1 次宿主收集；一次 preview() = 再 1 次；
//    快照端口存在时绝不调用旧按插件 names 端口；
//  - 排除自身冲突、外部同名（项目技能）冲突仍报；停用标记在两次快照间生效（无跨调用缓存）；
//  - 仅提供旧 environmentSkillNames 端口时仍能工作（含忽略实参的兼容实现）。
import { cp, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createCatalogService, gitPort, type CatalogService } from "@innocenceharness/harness-plugin-catalog";
import * as pluginSkills from "@innocenceharness/plugin-skills";
import { PluginCatalogChannels, type InstallPreview } from "../shared/pluginCatalogIpc";
import { initAppDataRoot } from "./appDataRoot";
import { createSkillValidationHost } from "./skillValidationHost";
import { registerPluginCatalogIpc, disposePluginCatalog } from "./pluginCatalogIpc";
import type { HarnessSettings } from "@innocenceharness/harness-electron";

const mocks = vi.hoisted(() => ({
  handlers: new Map<string, (...args: unknown[]) => Promise<unknown>>(),
  inventory: vi.fn(async () => [] as Array<{ id: string; title: string; state: string; core: boolean; client: boolean; toggleable: boolean; via: string }>),
  settings: { current: { workspaceRoot: "" } as Record<string, unknown> },
  setSettings: vi.fn(),
  appData: "",
  plugins: "",
  builtin: "",
  send: vi.fn(),
  validationHosts: [] as Array<{ names: (pluginId?: string) => Promise<string[]>; environmentSnapshot: () => Promise<unknown> }>,
}));

vi.mock("electron", () => ({
  app: { isPackaged: false },
  ipcMain: { handle: (channel: string, handler: never) => mocks.handlers.set(channel, handler) },
  BrowserWindow: { getAllWindows: () => [{ webContents: { send: mocks.send } }] },
}));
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
vi.mock("./defaultPluginMarkets", () => ({ defaultPluginMarkets: [] }));
vi.mock("./skillValidationHost", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./skillValidationHost")>();
  return {
    ...actual,
    createSkillValidationHost: (ports: Parameters<typeof actual.createSkillValidationHost>[0]) => {
      const host = actual.createSkillValidationHost(ports);
      mocks.validationHosts.push(host);
      return host;
    },
  };
});

const fixtureRoot = mkdtempSync(path.join(os.tmpdir(), "qa-f15-prod-"));
const workspace = path.join(fixtureRoot, "workspace");
initAppDataRoot(path.join(fixtureRoot, "app-data"));
mocks.appData = path.join(fixtureRoot, "app-data");
mocks.plugins = path.join(fixtureRoot, "plugins");
mocks.builtin = path.join(fixtureRoot, "builtin");
mocks.settings.current = { workspaceRoot: workspace };

let openServices: CatalogService[] = [];
const track = (service: CatalogService): CatalogService => { openServices.push(service); return service; };

afterAll(async () => { await disposePluginCatalog(); rmSync(fixtureRoot, { recursive: true, force: true }); });
beforeEach(async () => {
  await disposePluginCatalog();
  for (const service of openServices) await service.dispose();
  openServices = [];
  mocks.handlers.clear();
  mocks.validationHosts.length = 0;
  mocks.inventory.mockReset();
  mocks.inventory.mockResolvedValue([]);
  mocks.setSettings.mockReset();
  mocks.settings.current = { workspaceRoot: workspace };
  vi.restoreAllMocks();
  await rm(mocks.plugins, { recursive: true, force: true });
  await rm(workspace, { recursive: true, force: true });
  await rm(mocks.appData, { recursive: true, force: true });
});
afterEach(async () => { await disposePluginCatalog(); });

const skillFile = async (root: string, dir: string, name: string) => {
  await mkdir(path.join(root, dir), { recursive: true });
  await writeFile(path.join(root, dir, "SKILL.md"), `---\nname: ${name}\ndescription: ${name} description\n---\n\n${name} body.`, "utf8");
};

function makeRepo(name: string, skills: readonly string[]): string {
  const dir = path.join(fixtureRoot, `repo-${name}`);
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, "plugin.json"), JSON.stringify({ name, version: "1.0.0", skills: "skills" }), "utf8");
  for (const skill of skills) {
    mkdirSync(path.join(dir, "skills", skill), { recursive: true });
    writeFileSync(path.join(dir, "skills", skill, "SKILL.md"), `---\nname: ${skill}\ndescription: ${skill} description\n---\n\nBody.`, "utf8");
  }
  return dir;
}

const entry = (id: string, state: string) => ({ id, title: id, state, core: false, client: false, toggleable: true, via: "default" });
const run = <T,>(channel: string, ...args: unknown[]): Promise<T> => mocks.handlers.get(channel)!({}, ...args) as Promise<T>;

describe("QA F-15 production wiring collects the environment once per snapshot and once per preview", () => {
  it("three installed bundles: one snapshot = one host collection, one preview = exactly one more, never legacy names", async () => {
    const repos = [
      makeRepo("bundle-alpha", ["alpha-skill", "shared-skill"]),
      makeRepo("bundle-beta", ["beta-skill"]),
      makeRepo("bundle-gamma", ["gamma-skill"]),
    ];
    const repoByUrl = new Map(repos.map((dir, index) => [`https://git.example.org/team/bundle-${index}.git`, dir]));
    vi.spyOn(gitPort, "checkout").mockImplementation(async (source, destination) => {
      const from = repoByUrl.get(source.url)!;
      await cp(from, destination, { recursive: true });
      return "d".repeat(40);
    });

    registerPluginCatalogIpc();
    // 先经生产 IPC 预览并安装三个 bundle（安装阶段允许任意收集次数）。
    const installedIds: string[] = [];
    for (const [index] of repos.entries()) {
      const source = { url: `https://git.example.org/team/bundle-${index}.git` };
      const preview = await run<InstallPreview>(PluginCatalogChannels.pluginPreview, source);
      expect(preview.installable).toBe(true);
      await run(PluginCatalogChannels.pluginInstall, preview.token);
      installedIds.push(preview.id);
    }
    // 已安装插件出现在清单（active）中；外部项目技能 shared-skill 与 bundle-alpha 同名。
    mocks.inventory.mockResolvedValue([
      entry(installedIds[0]!, "active"), entry(installedIds[1]!, "active"), entry(installedIds[2]!, "active"),
    ]);
    await skillFile(workspace, path.join(".innocence", "skills", "shared-skill"), "shared-skill");

    const host = mocks.validationHosts.at(-1)!;
    expect(host).toBeTruthy();
    const snapshotSpy = vi.spyOn(host, "environmentSnapshot");
    const legacyNamesSpy = vi.spyOn(host, "names");
    // 宿主收集边界：collectSkillValidation 每执行一次恰好调用一次 scanSkillDiagnostics
    // 与一次 declaredMcpServices。（mocks.inventory 另被 pluginCatalogService 用来组装
    // DTO 的 inventory 字段，不属于环境收集，故不拿它当收集计数器。）
    const diskScan = vi.spyOn(pluginSkills, "scanSkillDiagnostics");
    const declarationRead = vi.spyOn(await import("./skillValidationEnvironment"), "declaredMcpServices");
    diskScan.mockClear();
    declarationRead.mockClear();

    // 1) 一次快照（force=true 绕过 DTO 缓存直达 catalog.snapshot()）：恰一次宿主收集。
    const snap1 = await run<{ installed: Array<{ id: string; loadable?: Array<{ invocation?: string }>; skipped?: Array<{ file?: string; reason?: string }>; installable: boolean }> }>(PluginCatalogChannels.pluginCatalogSnapshot, true);
    expect(snap1.installed).toHaveLength(3);
    expect(snapshotSpy).toHaveBeenCalledTimes(1);
    expect(legacyNamesSpy).not.toHaveBeenCalled();
    expect(diskScan).toHaveBeenCalledTimes(1);
    expect(declarationRead).toHaveBeenCalledTimes(1);

    // 自冲突排除 + 外部同名胜者仍报：
    const alpha = snap1.installed.find((row) => row.id === installedIds[0]!)!;
    const beta = snap1.installed.find((row) => row.id === installedIds[1]!)!;
    const gamma = snap1.installed.find((row) => row.id === installedIds[2]!)!;
    expect(alpha.installable).toBe(true);
    expect(alpha.loadable?.map((item) => item.invocation)).toContain("/alpha-skill");
    expect(alpha.skipped).toEqual([{ kind: "skill", file: "skills/shared-skill/SKILL.md", reason: "name-collision" }]);
    expect(beta.loadable?.map((item) => item.invocation)).toEqual(["/beta-skill"]);
    expect(beta.skipped).toEqual([]);
    expect(gamma.loadable?.map((item) => item.invocation)).toEqual(["/gamma-skill"]);
    expect(gamma.skipped).toEqual([]);

    // 2) 一次 preview()（同时触发内部 installed() 计算 replacing）：只再收集一次。
    const preview = await run<InstallPreview>(PluginCatalogChannels.pluginPreview, { url: "https://git.example.org/team/bundle-0.git" });
    expect(preview.replacing).toBe(true);
    expect(preview.installable).toBe(true);
    expect(preview.loadable?.map((item) => item.invocation)).toContain("/alpha-skill");
    expect(preview.skipped).toEqual([{ kind: "skill", file: "skills/shared-skill/SKILL.md", reason: "name-collision" }]);
    expect(snapshotSpy).toHaveBeenCalledTimes(2);
    expect(legacyNamesSpy).not.toHaveBeenCalled();
    expect(diskScan).toHaveBeenCalledTimes(2);
    expect(declarationRead).toHaveBeenCalledTimes(2);

    // 3) 两次快照之间停用外部同名项目技能：第二次快照反映新环境（无跨调用缓存）。
    await writeFile(path.join(workspace, ".innocence", "skills", "shared-skill", ".disabled"), "", "utf8");
    const snap2 = await run<{ installed: Array<{ id: string; loadable?: Array<{ invocation?: string }>; skipped?: Array<{ file?: string; reason?: string }> }> }>(PluginCatalogChannels.pluginCatalogSnapshot, true);
    expect(snapshotSpy).toHaveBeenCalledTimes(3);
    expect(legacyNamesSpy).not.toHaveBeenCalled();
    expect(diskScan).toHaveBeenCalledTimes(3);
    expect(declarationRead).toHaveBeenCalledTimes(3);
    const alphaAfter = snap2.installed.find((row) => row.id === installedIds[0]!)!;
    expect(alphaAfter.skipped).toEqual([]);
    expect(alphaAfter.loadable?.map((item) => item.invocation).sort()).toEqual(["/alpha-skill", "/shared-skill"]);

    // 4) 停用插件 B 本身：环境快照端口返回的集合也立即变化（同一宿主收集语义）。
    mocks.inventory.mockResolvedValue([
      entry(installedIds[0]!, "active"), entry(installedIds[1]!, "disabled-by-config"), entry(installedIds[2]!, "active"),
    ]);
    const snap3 = await run<{ installed: Array<{ id: string }> }>(PluginCatalogChannels.pluginCatalogSnapshot, true);
    expect(snap3.installed).toHaveLength(3);
    expect(snapshotSpy).toHaveBeenCalledTimes(4);
    expect(legacyNamesSpy).not.toHaveBeenCalled();
    // 同一宿主直接调用 environmentSnapshot() 同样反映最新清单（无内部缓存）。
    const afterToggle = await host.environmentSnapshot() as { all: readonly string[]; byPlugin: Record<string, readonly string[]> };
    expect(afterToggle.all).not.toContain("beta-skill");
    expect(afterToggle.byPlugin[installedIds[0]!]).not.toContain("alpha-skill");
  });
});

describe("QA F-15 legacy environmentSkillNames port alone remains compatible", () => {
  it("uses validation.names(pluginId) when no snapshot port is supplied and excludes only self", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "qa-f15-legacy-"));
    const repo = path.join(root, "repo");
    const servicesRoot = path.join(root, "state");
    const pluginsRoot = path.join(root, "plugins");
    await mkdir(repo, { recursive: true });
    await writeFile(path.join(repo, "plugin.json"), JSON.stringify({ name: "legacy-pack", skills: "skills" }), "utf8");
    await skillFile(repo, "skills/own-skill", "own-skill");
    await skillFile(repo, "skills/foreign-skill", "foreign-skill");
    const host = createSkillValidationHost({
      workspaceRoot: () => root, userDataRoot: () => path.join(root, "user"),
      builtinRoot: () => path.join(root, "builtin"), pluginRoot: () => pluginsRoot,
      settings: () => ({ workspaceRoot: root, pluginToggles: {} } as unknown as HarnessSettings),
      inventory: async () => [],
    });
    // 外部来源（项目技能 foreign-skill）与候选中的 foreign-skill 同名。
    await skillFile(root, path.join(".innocence", "skills", "foreign-skill"), "foreign-skill");
    // 模拟宿主环境名：真实宿主收集一次后缓存到此数组仅为测试夹具，端口每次调用读取它。
    const hostNames = vi.spyOn(host, "names").mockImplementation(async (pluginId?: string) =>
      pluginId === undefined ? ["foreign-skill", "own-skill"] : ["foreign-skill"]);
    const names = vi.fn(async (pluginId?: string) => host.names(pluginId));
    const service = track(createCatalogService({
      getStateRoot: () => servicesRoot, getPluginRoot: () => pluginsRoot,
      git: { async checkout(_source, destination) { await cp(repo, destination, { recursive: true }); return "e".repeat(40); } },
      environmentSkillNames: names,
    }));
    try {
      const source = { url: "https://git.example.org/team/legacy.git" };
      const preview = await service.preview(source);
      expect(preview.loadable).toEqual([{ kind: "skill", file: "skills/own-skill/SKILL.md", invocation: "/own-skill" }]);
      expect(preview.skipped).toEqual([{ kind: "skill", file: "skills/foreign-skill/SKILL.md", reason: "name-collision" }]);
      await service.install(preview.token);
      names.mockClear();
      hostNames.mockClear();
      const row = (await service.snapshot()).installed[0]!;
      expect(row.loadable).toEqual([{ kind: "skill", file: "skills/own-skill/SKILL.md", invocation: "/own-skill" }]);
      expect(row.skipped).toEqual([{ kind: "skill", file: "skills/foreign-skill/SKILL.md", reason: "name-collision" }]);
      expect(names).toHaveBeenCalledWith(row.id);
      expect(hostNames).toHaveBeenCalledWith(row.id);
    } finally {
      await service.dispose();
    }
  });

  it("works with an argument-ignoring legacy port for both preview and installed snapshot", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "qa-f15-ignore-"));
    const repo = path.join(root, "repo");
    await mkdir(repo, { recursive: true });
    await writeFile(path.join(repo, "plugin.json"), JSON.stringify({ name: "ignore-pack", skills: "skills" }), "utf8");
    await skillFile(repo, "skills/keep-me", "keep-me");
    await skillFile(repo, "skills/taken-one", "taken-one");
    const legacyNames = vi.fn(async () => ["taken-one"]);
    const service = track(createCatalogService({
      getStateRoot: () => path.join(root, "state"), getPluginRoot: () => path.join(root, "plugins"),
      git: { async checkout(_source, destination) { await cp(repo, destination, { recursive: true }); return "f".repeat(40); } },
      environmentSkillNames: legacyNames,
    }));
    try {
      const preview = await service.preview({ url: "https://git.example.org/team/ignore.git" });
      expect(preview.installable).toBe(true);
      expect(preview.loadable?.map((item) => item.invocation)).toEqual(["/keep-me"]);
      expect(preview.skipped).toEqual([{ kind: "skill", file: "skills/taken-one/SKILL.md", reason: "name-collision" }]);
      await service.install(preview.token);
      legacyNames.mockClear();
      const row = (await service.snapshot()).installed[0]!;
      expect(row.loadable?.map((item) => item.invocation)).toEqual(["/keep-me"]);
      expect(row.skipped).toEqual([{ kind: "skill", file: "skills/taken-one/SKILL.md", reason: "name-collision" }]);
      // 目录按契约以插件 id 传参；忽略实参的旧实现不报错且结果一致。
      expect(legacyNames.mock.calls).toEqual([[row.id]]);
    } finally {
      await service.dispose();
    }
  });
});

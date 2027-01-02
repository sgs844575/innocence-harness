// QA 独立验证（G-17 · 第二轮）：F-1 全回路用真实临时目录走查——
// install → snapshot 可加载且未阻断 → 替换 preview 可安装 → 外部同名胜者
// 仍报 name-collision → uninstall 仅移除受管副本且保留 plugin-data。
// 环境名端口按裁定排除被检查插件自身（pluginId），外部冲突照常保留。
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cp, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { createCatalogService, inspectPlugin, type CatalogService, type GitPort } from "../src/index";

let root: string;
let repo: string;
let service: CatalogService;
const source = { url: "https://git.example.org/team/skill-loop.git" };
const fakeGit = (): GitPort => ({ async checkout(_source, destination) { await cp(repo, destination, { recursive: true }); return "c".repeat(40); } });
const write = async (relative: string, value: unknown) => {
  const file = path.join(repo, relative); await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, typeof value === "string" ? value : JSON.stringify(value), "utf8");
};
const skill = (dir: string, name: string) => write(`${dir}/SKILL.md`, `---\nname: ${name}\ndescription: ${name} description\n---\n${name} body.`);
const local = (environmentSkillNames?: (pluginId?: string) => Promise<readonly string[]>) =>
  createCatalogService({ getStateRoot: () => path.join(root, "state"), getPluginRoot: () => path.join(root, "plugins"), git: fakeGit(), environmentSkillNames });

beforeEach(async () => { root = await mkdtemp(path.join(os.tmpdir(), "skill-import-loop-")); repo = path.join(root, "repo"); await mkdir(repo); });
afterEach(async () => { await service?.dispose(); vi.restoreAllMocks(); await rm(root, { recursive: true, force: true }); });

describe("QA F-1 installed-plugin full loop with a real temp catalog", () => {
  it("install → snapshot loadable/unblocked → replacement preview installable → uninstall keeps plugin-data", async () => {
    await write("plugin.json", { name: "doc-bundle", version: "1.0.0", skills: "skills" });
    await skill("skills/doc-check", "doc-check");
    await skill("skills/unique", "unique");
    // 端口排除被检查插件自身：installed()/preview() 传入其 id 时不含自身技能。
    const names = vi.fn(async (pluginId?: string) => pluginId === undefined ? ["doc-check", "unique"] : []);
    service = local(names);

    const preview = await service.preview(source);
    expect(preview).toMatchObject({ format: "bundle", installable: true, replacing: false });
    expect(preview.blocked).toBeUndefined();
    expect(preview.loadable?.map((c) => c.invocation).sort()).toEqual(["/doc-check", "/unique"]);
    expect(preview.skipped).toEqual([]);
    await service.install(preview.token);

    // 安装后重检：自身技能不再自冲突，可加载且未阻断（F-1 核心）。
    const installed = (await service.snapshot()).installed[0];
    expect(installed).toMatchObject({ id: preview.id, installable: true, components: ["skills"] });
    expect(installed.blocked).toBeUndefined();
    expect(installed.loadable?.map((c) => c.invocation).sort()).toEqual(["/doc-check", "/unique"]);
    expect(installed.skipped).toEqual([]);
    expect(names).toHaveBeenCalledWith(preview.id);

    // 替换预览仍可安装（更新不被自冲突禁用）。
    await write("plugin.json", { name: "doc-bundle", version: "2.0.0", skills: "skills" });
    const replacement = await service.preview(source);
    expect(replacement).toMatchObject({ replacing: true, installable: true, version: "2.0.0" });
    expect(replacement.loadable?.map((c) => c.invocation).sort()).toEqual(["/doc-check", "/unique"]);
    expect(replacement.skipped).toEqual([]);
    await service.install(replacement.token);

    // 卸载只移除受管副本；plugin-data/<id> 用户数据保留。
    const dataDir = path.join(root, "plugin-data", preview.id);
    await mkdir(dataDir, { recursive: true });
    await writeFile(path.join(dataDir, "state.json"), JSON.stringify({ retained: true }), "utf8");
    await service.uninstall(preview.id);
    expect((await service.snapshot()).installed).toEqual([]);
    await expect(readdir(path.join(root, "plugins"))).resolves.toEqual([]);
    expect(JSON.parse(await readFile(path.join(dataDir, "state.json"), "utf8"))).toEqual({ retained: true });
  });

  it("keeps an external same-name winner as a per-skill collision while the unique skill stays loadable", async () => {
    await write("plugin.json", { name: "collision-bundle", skills: "skills" });
    await skill("skills/doc-check", "doc-check");
    await skill("skills/unique", "unique");
    // 项目同名 doc-check 获胜；端口排除自身后仍含外部 doc-check。
    const names = vi.fn(async (pluginId?: string) => pluginId === undefined ? ["doc-check", "unique"] : ["doc-check"]);
    service = local(names);
    const preview = await service.preview(source);
    await service.install(preview.token);
    const installed = (await service.snapshot()).installed[0];
    expect(installed.loadable).toEqual([{ kind: "skill", file: "skills/unique/SKILL.md", invocation: "/unique" }]);
    expect(installed.skipped).toEqual([{ kind: "skill", file: "skills/doc-check/SKILL.md", reason: "name-collision" }]);
    expect(installed.installable).toBe(true);
    const reinspect = await inspectPlugin(path.join(root, "plugins", preview.id), { existingSkillNames: new Set(await names(preview.id)) });
    expect(reinspect.skipped).toEqual(installed.skipped);
    expect(reinspect.loadable).toEqual(installed.loadable);
  });

  it("models toggle-off by dropping the plugin's own names without removing the managed copy", async () => {
    await write("plugin.json", { name: "toggle-bundle", skills: "skills" });
    await skill("skills/doc-check", "doc-check");
    let disabled = false;
    // 宿主契约：排除被检查插件自身；停用后该插件不再贡献任何名字。
    const names = vi.fn(async (pluginId?: string) => disabled || pluginId !== undefined ? [] : ["doc-check"]);
    service = local(names);
    const preview = await service.preview(source);
    await service.install(preview.token);
    expect(await names()).toContain("doc-check");
    disabled = true;
    expect(await names()).not.toContain("doc-check");
    expect((await service.snapshot()).installed).toHaveLength(1);
    await service.uninstall(preview.id);
    expect((await service.snapshot()).installed).toEqual([]);
  });

  it("installs a bare-command-only bundle end to end", async () => {
    await write("plugin.json", { name: "bare-only", commands: "commands" });
    await write("commands/release.md", "Run the release command.");
    service = local();
    const preview = await service.preview(source);
    expect(preview).toMatchObject({ components: ["commands"], installable: true });
    expect(preview.blocked).toBeUndefined();
    expect(preview.loadable).toEqual([{ kind: "command", file: "commands/release.md", invocation: "/release" }]);
    await service.install(preview.token);
    expect((await service.snapshot()).installed[0].installable).toBe(true);
  });
});

// QA 独立验证（G-17）：清单优先级在预览、安装后扫描与运行时装载三处一致。
// 用真实临时根 + 假 GitPort 走查 preview → install → installed()，并核对
// bundleManifest 与 resolveManifest 选中同一份；原生包 + 根 plugin.json 归 bundle。
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { cp, mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { bundleManifest, createCatalogService, inspectPlugin, resolveManifest, type CatalogService, type GitPort } from "../src/index";

let root: string;
let repo: string;
let service: CatalogService;
const source = { url: "https://git.example.org/team/precedence.git" };
const fakeGit = (): GitPort => ({ async checkout(_source, destination) { await cp(repo, destination, { recursive: true }); return "b".repeat(40); } });
const write = async (relative: string, value: unknown) => {
  const file = path.join(repo, relative); await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, typeof value === "string" ? value : JSON.stringify(value), "utf8");
};
const skill = (dir: string, name: string) => write(`${dir}/SKILL.md`, `---\nname: ${name}\ndescription: ${name} body\n---\n${name}.`);
beforeEach(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), "catalog-precedence-"));
  repo = path.join(root, "repo"); await mkdir(repo);
  service = createCatalogService({ getStateRoot: () => path.join(root, "state"), getPluginRoot: () => path.join(root, "plugins"), git: fakeGit() });
});
afterEach(async () => { await service.dispose(); await rm(root, { recursive: true, force: true }); });

describe("QA manifest precedence agreement across preview, install scan and runtime", () => {
  it("selects the sub-directory manifest over a root manifest and reports the ignored candidates", async () => {
    await write("plugin.json", { name: "root-choice", skills: "skills" });
    await write(".claude-plugin/plugin.json", { name: "second-choice", skills: "skills" });
    await write(".codex-plugin/plugin.json", { name: "first-choice", skills: "skills" });
    await skill("skills/review", "review");
    const selection = await resolveManifest(repo);
    expect(selection).toMatchObject({ chosen: ".codex-plugin/plugin.json", ignored: [".claude-plugin/plugin.json", "plugin.json"] });
    expect(await bundleManifest(repo)).toEqual(selection?.manifest);
    const preview = await service.preview(source);
    expect(preview).toMatchObject({ name: "first-choice", format: "bundle", manifest: { chosen: ".codex-plugin/plugin.json", ignored: [".claude-plugin/plugin.json", "plugin.json"] }, installable: true });
    await service.install(preview.token);
    const installed = (await service.snapshot()).installed[0];
    // 安装后扫描与预览选中同一份清单，可加载技能一致。
    expect(installed.manifest).toEqual(preview.manifest);
    expect(installed.loadable).toEqual(preview.loadable);
    const installedRoot = path.join(root, "plugins", preview.id);
    expect(await bundleManifest(installedRoot)).toEqual(selection?.manifest);
    expect((await inspectPlugin(installedRoot)).loadable).toEqual(preview.loadable);
  });

  it("round-trips a root-only bundle and keeps preview, installed scan and runtime manifest identical", async () => {
    await write("plugin.json", { name: "root-bundle", version: "3.1.0", skills: "skills" });
    await skill("skills/alpha", "alpha");
    await skill("skills/beta", "beta");
    const preview = await service.preview(source);
    expect(preview).toMatchObject({ format: "bundle", version: "3.1.0", manifest: { chosen: "plugin.json", candidates: ["plugin.json"], ignored: [] }, installable: true });
    expect(preview.loadable?.map((c) => c.invocation).sort()).toEqual(["/alpha", "/beta"]);
    await service.install(preview.token);
    const installedRoot = path.join(root, "plugins", preview.id);
    const installed = (await service.snapshot()).installed[0];
    expect(installed.manifest).toEqual({ chosen: "plugin.json", candidates: ["plugin.json"], ignored: [] });
    expect(installed.loadable).toEqual(preview.loadable);
    // 运行时 bundleManifest（生态适配器/会话扫描所用）与预览/安装后扫描一致。
    expect(await bundleManifest(installedRoot)).toEqual(await bundleManifest(repo));
    await service.uninstall(preview.id);
    expect((await service.snapshot()).installed).toEqual([]);
  });

  it("flips a native package with a root plugin.json to bundle format in preview and scan", async () => {
    await write("package.json", { name: "native-name", version: "1.0.0" });
    await write("dist/index.js", "export default {};");
    await write("plugin.json", { name: "standard-name", skills: "skills" });
    await skill("skills/gamma", "gamma");
    const preview = await service.preview(source);
    expect(preview).toMatchObject({ format: "bundle", name: "standard-name", manifest: { chosen: "plugin.json" } });
    expect(preview.loadable).toEqual([{ kind: "skill", file: "skills/gamma/SKILL.md", invocation: "/gamma" }]);
    await service.install(preview.token);
    const installedRoot = path.join(root, "plugins", preview.id);
    expect((await inspectPlugin(installedRoot)).format).toBe("bundle");
    expect(await bundleManifest(installedRoot)).toMatchObject({ name: "standard-name" });
  });

  it("keeps a native package without a bundle manifest on the runtime path", async () => {
    await write("package.json", { name: "pure-native", version: "2.0.0" });
    await write("dist/index.js", "export default {};");
    expect(await resolveManifest(repo)).toBeUndefined();
    const preview = await service.preview(source);
    expect(preview).toMatchObject({ format: "native", installable: true });
    expect(preview.loadable).toEqual([{ kind: "runtime", file: "dist/index.js" }]);
    expect(preview.manifest).toBeUndefined();
  });

  it("fails preview on an invalid chosen manifest without falling through to a valid lower candidate", async () => {
    await write(".codex-plugin/plugin.json", "{ not valid json");
    await write("plugin.json", { name: "valid-root", skills: "skills" });
    await skill("skills/review", "review");
    await expect(service.preview(source)).rejects.toThrow();
    expect((await service.snapshot()).installed).toEqual([]);
    expect(await readdir(path.join(root, "state", "staging"))).toEqual([]);
  });
});

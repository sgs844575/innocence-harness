import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs, { cp, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { createCatalogService, inspectPlugin, isManagedNativeInstallation, normalizeSource, type CatalogService, type GitPort, type SkillEnvironmentSnapshot } from "../src/index";

const filesystem = vi.hoisted(() => ({ readFile: vi.fn(), rename: vi.fn() }));
vi.mock("node:fs/promises", async (importOriginal) => {
  const original = await importOriginal<typeof import("node:fs/promises")>();
  return { ...original, readFile: filesystem.readFile, rename: filesystem.rename };
});

let root: string;
let repo: string;
let service: CatalogService;
let fail = false;
const source = { url: "https://git.example.org/team/extensions.git" };
const fakeGit = (): GitPort => ({ async checkout(_source, destination) { if (fail) throw new Error("Network unavailable"); await cp(repo, destination, { recursive: true }); return "a".repeat(40); } });
const write = async (relative: string, value: unknown) => {
  const file = path.join(repo, relative); await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, typeof value === "string" ? value : JSON.stringify(value), "utf8");
};
beforeEach(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), "catalog-test-"));
  repo = path.join(root, "repo"); await mkdir(repo); fail = false;
  filesystem.readFile.mockReset();
  filesystem.rename.mockReset();
  filesystem.readFile.mockImplementation(fs.readFile.bind(fs));
  filesystem.rename.mockImplementation(fs.rename.bind(fs));
  service = createCatalogService({ getStateRoot: () => path.join(root, "state"), getPluginRoot: () => path.join(root, "plugins"), git: fakeGit() });
});
afterEach(async () => { await service.dispose(); vi.restoreAllMocks(); await rm(root, { recursive: true, force: true }); });
async function bundle(prefix = "") {
  await write(`${prefix}.codex-plugin/plugin.json`, { name: "review-helper", version: "1.0.0", skills: "./custom-skills", hooks: "./hooks.json" });
  await write(`${prefix}hooks.json`, { hooks: { Stop: [{ hooks: [{ type: "command", command: "node finish.js" }] }] } });
  await write(`${prefix}custom-skills/review/SKILL.md`, "---\nname: review\ndescription: Review changes\n---\nReview the current changes.");
}
const skillFixture = (dir: string, name: string) => write(`${dir}/SKILL.md`, `---\nname: ${name}\ndescription: ${name} description\n---\n${name} body.`);
describe("plugin catalog", () => {
  it("核对旧回执时保留安装时计算目录编号所用的子路径", async () => {
    const pkg = { name: "nested" };
    await write("plugins/nested/package.json", pkg);
    await write("plugins/nested/dist/index.js", "export default {};");
    const preview = await service.preview({ ...source, path: "././plugins/nested" });
    await service.install(preview.token);
    expect(await isManagedNativeInstallation(path.join(root, "plugins", preview.id), pkg)).toBe(true);
  });
  it("按规范来源、安装目录与原生包信息核对已有安装回执", async () => {
    const pkg = { name: "native-extension" };
    await write("package.json", pkg);
    await write("dist/index.js", "export default {};");
    const preview = await service.preview(source);
    await service.install(preview.token);
    const dir = path.join(root, "plugins", preview.id);
    const file = path.join(dir, ".installation.json");
    const receipt = JSON.parse(await readFile(file, "utf8"));
    expect(await isManagedNativeInstallation(dir, pkg)).toBe(true);
    expect(await isManagedNativeInstallation(dir, { ...pkg, version: "2" })).toBe(false);
    for (const invalid of [
      { id: "installed-0000000000000000" }, { commit: "not-a-revision" },
      { installedAt: null }, { source: { url: "file:///outside" } },
      { source: { url: "https://git.example.org/other.git" } },
      { components: [] }, { installable: false }, { unsupported: ["buildRequired"] },
    ]) {
      await writeFile(file, JSON.stringify({ ...receipt, ...invalid }), "utf8");
      expect(await isManagedNativeInstallation(dir, pkg)).toBe(false);
    }
  });
  it("previews without installing, installs custom component paths, updates, and uninstalls only managed copies", async () => {
    await bundle();
    const preview = await service.preview(source);
    expect(preview).toMatchObject({ title: "review-helper", components: ["skills", "hooks"], unsupported: [], installable: true, replacing: false });
    expect((await service.snapshot()).installed).toEqual([]);
    await service.install(preview.token);
    expect((await service.snapshot()).installed).toHaveLength(1);
    const next = await service.preview(source);
    expect(next.replacing).toBe(true);
    await service.install(next.token);
    expect(await readFile(path.join(root, "plugins", next.id, "custom-skills/review/SKILL.md"), "utf8")).toContain("Review the current changes.");
    await expect(service.uninstall("../repo")).rejects.toThrow("managed");
    await service.uninstall(next.id);
    expect((await service.snapshot()).installed).toEqual([]);
  });
  it("accepts both catalog layouts and isolates unsupported entries", async () => {
    await write(".agents/plugins/marketplace.json", { name: "team", interface: { displayName: "Team tools" }, plugins: [
      { name: "review", source: { source: "local", path: "./plugins/review" } },
      { name: "remote", source: { source: "git-subdir", url: source.url, path: "plugins/remote", sha: "abc123" } },
      { name: "registry", source: { source: "npm", package: "tool" } },
      { name: "blocked", source: "./blocked", policy: { installation: "NOT_AVAILABLE" } },
      { name: "escape", source: "../escape" },
    ] });
    await service.addMarket(source);
    const market = (await service.snapshot()).markets[0];
    expect(market.title).toBe("Team tools");
    expect(market.entries[0].source?.path).toBe("plugins/review");
    expect(market.entries[1].source?.ref).toBe("abc123");
    expect(market.entries.slice(2).every((row) => row.unavailable && !row.source)).toBe(true);
    await rm(path.join(repo, ".agents"), { recursive: true });
    await write(".claude-plugin/marketplace.json", { name: "team", plugins: [{ name: "local", source: "./plugin" }] });
    await service.refreshMarket(market.id);
    expect((await service.snapshot()).markets[0].entries[0].name).toBe("local");
  });
  it("keeps registration order and collision reasons after installing a mixed bundle", async () => {
    await write("plugin.json", { name: "mixed", skills: ["./skills", "removed"], commands: "extras" });
    await skillFixture("skills/review", "review");
    await write("commands/review.md", "Review again.");
    await write("commands/broken.md", "---\nname: check\n---\nNo description.");
    await write("extras/check.md", "Check changes.");
    const preview = await service.preview(source);
    expect(preview.loadable).toEqual([
      { kind: "skill", file: "skills/review/SKILL.md", invocation: "/review" },
      { kind: "command", file: "extras/check.md", invocation: "/check" },
    ]);
    expect(preview.skipped).toHaveLength(3);
    expect(preview.skipped).toEqual(expect.arrayContaining([
      { kind: "skills", reason: "missing-component" },
      { kind: "command", file: "commands/review.md", reason: "name-collision" },
      { kind: "command", file: "commands/broken.md", reason: "required-empty" },
    ]));
    await service.install(preview.token);
    expect((await service.snapshot()).installed).toMatchObject([
      { installable: true, loadable: preview.loadable, skipped: preview.skipped },
    ]);
  });
  it("retains the last catalog on refresh failure and leaves installations when removing a market", async () => {
    await bundle();
    await write("marketplace.json", { name: "test", plugins: [{ name: "review-helper", source: "./" }] });
    await service.addMarket(source);
    await service.install((await service.preview(source)).token);
    const market = (await service.snapshot()).markets[0];
    fail = true;
    await expect(service.refreshMarket(market.id)).rejects.toThrow("Network unavailable");
    expect((await service.snapshot()).markets[0]).toEqual(market);
    await service.removeMarket(market.id);
    expect((await service.snapshot()).installed).toHaveLength(1);
    expect(await readdir(path.join(root, "state", "staging"))).toEqual([]);
  });
  it("blocks unsupported-only bundles and unbuilt native repositories", async () => {
    await write(".codex-plugin/plugin.json", { name: "connector", apps: "./.app.json" });
    const preview = await service.preview(source);
    expect(preview.installable).toBe(false);
    await expect(service.install(preview.token)).rejects.toThrow("no supported");
    await service.discard(preview.token);
    await rm(path.join(repo, ".codex-plugin"), { recursive: true });
    await write("package.json", { name: "native-extension" });
    expect((await service.preview(source)).unsupported).toEqual(["buildRequired"]);
  });
  it("refuses overwriting an unmanaged directory even when its generated id matches", async () => {
    await bundle(); const preview = await service.preview(source);
    await mkdir(path.join(root, "plugins", preview.id), { recursive: true });
    await expect(service.install(preview.token)).rejects.toThrow("unmanaged");
  });
  it("rejects directory links in downloaded content", async () => {
    await bundle();
    await mkdir(path.join(root, "outside"));
    await symlink(path.join(root, "outside"), path.join(repo, "linked"), "junction");
    await expect(service.preview(source)).rejects.toThrow("link");
  });
  it("round-trips a root-manifest bundle through preview, install and managed uninstall", async () => {
    await write("plugin.json", { name: "root-bundle", version: "2.0.0", skills: "skills" });
    await write("skills/review/SKILL.md", "---\nname: review\ndescription: Review changes\n---\nReview.");
    const preview = await service.preview(source);
    expect(preview).toMatchObject({ format: "bundle", version: "2.0.0", manifest: { chosen: "plugin.json" }, installable: true, replacing: false });
    expect((await service.snapshot()).installed).toEqual([]);
    await service.install(preview.token);
    expect((await service.snapshot()).installed[0]).toMatchObject({ id: preview.id, manifest: { chosen: "plugin.json" }, installable: true });
    await write("../plugin-data/root-bundle/state.json", { retained: true });
    await service.uninstall(preview.id);
    expect((await service.snapshot()).installed).toEqual([]);
    expect(JSON.parse(await readFile(path.join(root, "plugin-data/root-bundle/state.json"), "utf8"))).toEqual({ retained: true });
  });
  it("skips malformed, incomplete and environment-colliding skills individually", async () => {
    await write("plugin.json", { name: "mixed-skills", skills: "skills" });
    await write("skills/good/SKILL.md", "---\nname: good\ndescription: Good skill\n---\nGood.");
    await write("skills/broken/SKILL.md", "---\nname: [unterminated\n---\nBroken.");
    await write("skills/empty/SKILL.md", "---\nname: ''\ndescription: Missing name\n---\nEmpty.");
    await write("skills/taken/SKILL.md", "---\nname: taken\ndescription: Already present\n---\nTaken.");
    const local = createCatalogService({ getStateRoot: () => path.join(root, "state"), getPluginRoot: () => path.join(root, "plugins"), git: fakeGit(), environmentSkillNames: async () => ["taken"] });
    try {
      const preview = await local.preview(source);
      expect(preview).toMatchObject({ components: ["skills"], installable: true });
      expect(preview.loadable).toEqual([{ kind: "skill", file: "skills/good/SKILL.md", invocation: "/good" }]);
      expect(preview.skipped).toEqual(expect.arrayContaining([
        { kind: "skill", file: "skills/broken/SKILL.md", reason: "frontmatter-unparseable" },
        { kind: "skill", file: "skills/empty/SKILL.md", reason: "required-empty" },
        { kind: "skill", file: "skills/taken/SKILL.md", reason: "name-collision" },
      ]));
      expect(preview.skipped).toHaveLength(3);
    } finally { await local.dispose(); }
  });
  it("omits collision skips when no environment port is supplied", async () => {
    await write("plugin.json", { name: "standalone" });
    await write("skills/review/SKILL.md", "---\nname: review\ndescription: Review changes\n---\nReview.");
    expect((await service.preview(source)).skipped).toEqual([]);
  });
  it("排除自身生效技能后仍报告安装副本可加载并允许替换预览", async () => {
    await write("plugin.json", { name: "self-collision", skills: "skills" });
    await write("skills/review/SKILL.md", "---\nname: review\ndescription: Review changes\n---\nReview.");
    const initial = await service.preview(source);
    await service.install(initial.token);
    let activeNames: string[] = [];
    const names = vi.fn(async (pluginId?: string) => pluginId === initial.id ? [] : activeNames);
    const local = createCatalogService({ getStateRoot: () => path.join(root, "state"), getPluginRoot: () => path.join(root, "plugins"), git: fakeGit(), environmentSkillNames: names });
    try {
      activeNames = ["review"];
      const installed = (await local.snapshot()).installed[0];
      expect(installed).toMatchObject({ components: ["skills"], loadable: [{ kind: "skill", file: "skills/review/SKILL.md", invocation: "/review" }], skipped: [], installable: true });
      expect(installed.blocked).toBeUndefined();
      const replacement = await local.preview(source);
      expect(replacement).toMatchObject({ replacing: true, installable: true, components: ["skills"], loadable: [{ kind: "skill", file: "skills/review/SKILL.md", invocation: "/review" }], skipped: [] });
      expect(names.mock.calls).toEqual([[initial.id], [initial.id], [initial.id]]);
    } finally { await local.dispose(); }
  });
  it("排除已检查插件自身层后仍保留来自其他来源的同名冲突", async () => {
    await write("plugin.json", { name: "external-collision", skills: "skills" });
    await write("skills/review/SKILL.md", "---\nname: review\ndescription: Review changes\n---\nReview.");
    await write("skills/unique/SKILL.md", "---\nname: unique\ndescription: Unique skill\n---\nUnique.");
    await service.install((await service.preview(source)).token);
    const installed = (await service.snapshot()).installed[0]!;
    const names = vi.fn(async (pluginId?: string) => pluginId === installed.id ? ["review"] : ["review", "unique"]);
    const local = createCatalogService({ getStateRoot: () => path.join(root, "state"), getPluginRoot: () => path.join(root, "plugins"), git: fakeGit(), environmentSkillNames: names });
    try {
      const row = (await local.snapshot()).installed[0];
      expect(row).toMatchObject({ components: ["skills"], installable: true });
      expect(row.loadable).toEqual([{ kind: "skill", file: "skills/unique/SKILL.md", invocation: "/unique" }]);
      expect(row.skipped).toEqual([{ kind: "skill", file: "skills/review/SKILL.md", reason: "name-collision" }]);
      expect(names.mock.calls).toEqual([[installed.id]]);
    } finally { await local.dispose(); }
  });
  it("collects one environment snapshot for a three-install snapshot and reuses it for previews", async () => {
    await write("plugin.json", { name: "shared-environment", skills: "skills" });
    await skillFixture("skills/doc-check", "doc-check");
    await skillFixture("skills/unique", "unique");
    const initial = await service.preview(source);
    await service.install(initial.token);
    const installedId = initial.id;
    for (let index = 0; index < 2; index++) {
      const suffix = (index + 1).toString(16).repeat(16);
      const id = `${installedId.slice(0, -16)}${suffix}`;
      await cp(path.join(root, "plugins", installedId), path.join(root, "plugins", id), { recursive: true });
      const receiptFile = path.join(root, "plugins", id, ".installation.json");
      const receipt = JSON.parse(await readFile(receiptFile, "utf8"));
      receipt.id = id;
      await writeFile(receiptFile, JSON.stringify(receipt), "utf8");
    }
    const byPlugin: Record<string, readonly string[]> = { [installedId]: ["doc-check", "external"] };
    const environmentSkillSnapshot = vi.fn(async (): Promise<SkillEnvironmentSnapshot> => ({
      all: ["doc-check", "unique", "external"],
      byPlugin,
    }));
    const environmentSkillNames = vi.fn(async () => ["doc-check", "unique", "external"]);
    const local = createCatalogService({ getStateRoot: () => path.join(root, "state"), getPluginRoot: () => path.join(root, "plugins"), git: fakeGit(), environmentSkillSnapshot, environmentSkillNames });
    try {
      const snapshot = await local.snapshot();
      expect(snapshot.installed).toHaveLength(3);
      expect(environmentSkillSnapshot).toHaveBeenCalledOnce();
      expect(environmentSkillNames).not.toHaveBeenCalled();
      const original = snapshot.installed.find((row) => row.id === installedId)!;
      expect(original).toMatchObject({ installable: true, skipped: [{ kind: "skill", file: "skills/doc-check/SKILL.md", reason: "name-collision" }] });
      expect(original.loadable?.map((row) => row.invocation)).toEqual(["/unique"]);
      // 端口未提供其他 id 的排除视图时按完整环境回退，外部同名冲突仍被报告。
      expect(snapshot.installed.filter((row) => row.id !== installedId).every((row) => row.skipped?.some((skip) => skip.reason === "name-collision"))).toBe(true);
      const preview = await local.preview(source);
      expect(preview).toMatchObject({ replacing: true, installable: true, skipped: [{ kind: "skill", file: "skills/doc-check/SKILL.md", reason: "name-collision" }] });
      expect(environmentSkillSnapshot).toHaveBeenCalledTimes(2);
      expect(environmentSkillNames).not.toHaveBeenCalled();
      // 下一次快照重新收集，不跨调用缓存环境，开关或清单变化会立即反映。
      environmentSkillSnapshot.mockResolvedValueOnce({ all: [], byPlugin: {} });
      const refreshed = await local.snapshot();
      expect(environmentSkillSnapshot).toHaveBeenCalledTimes(3);
      expect(refreshed.installed.every((row) => row.loadable?.length === 2 && row.skipped?.length === 0)).toBe(true);
    } finally { await local.dispose(); }
  });
  it("keeps external collisions in snapshot-derived plugin exclusion views", async () => {
    await write("plugin.json", { name: "external-snapshot-collision", skills: "skills" });
    await skillFixture("skills/doc-check", "doc-check");
    await skillFixture("skills/unique", "unique");
    const initial = await service.preview(source);
    await service.install(initial.token);
    const environmentSkillSnapshot = vi.fn(async (): Promise<SkillEnvironmentSnapshot> => ({
      all: ["doc-check", "unique"], byPlugin: { [initial.id]: ["doc-check"] },
    }));
    const local = createCatalogService({ getStateRoot: () => path.join(root, "state"), getPluginRoot: () => path.join(root, "plugins"), git: fakeGit(), environmentSkillSnapshot });
    try {
      const installed = (await local.snapshot()).installed[0]!;
      expect(installed).toMatchObject({ installable: true, skipped: [{ kind: "skill", file: "skills/doc-check/SKILL.md", reason: "name-collision" }] });
      expect(installed.loadable).toEqual([{ kind: "skill", file: "skills/unique/SKILL.md", invocation: "/unique" }]);
      expect(environmentSkillSnapshot).toHaveBeenCalledOnce();
      const replacement = await local.preview(source);
      expect(replacement).toMatchObject({ replacing: true, installable: true, skipped: [{ kind: "skill", file: "skills/doc-check/SKILL.md", reason: "name-collision" }] });
      expect(environmentSkillSnapshot).toHaveBeenCalledTimes(2);
    } finally { await local.dispose(); }
  });
  it("keeps an argument-ignoring environment port backward compatible for previews and snapshots", async () => {
    await write("plugin.json", { name: "legacy-port", skills: "skills" });
    await write("skills/unique/SKILL.md", "---\nname: unique\ndescription: Unique skill\n---\nUnique.");
    const local = createCatalogService({ getStateRoot: () => path.join(root, "state"), getPluginRoot: () => path.join(root, "plugins"), git: fakeGit(), environmentSkillNames: async () => [] });
    try {
      const preview = await local.preview(source);
      expect(preview.loadable).toEqual([{ kind: "skill", file: "skills/unique/SKILL.md", invocation: "/unique" }]);
      await local.install(preview.token);
      expect((await local.snapshot()).installed[0].loadable).toEqual(preview.loadable);
    } finally { await local.dispose(); }
  });
  it("passes the candidate source identity to the environment port for a fresh preview", async () => {
    await write("plugin.json", { name: "candidate-id", skills: "skills" });
    await write("skills/unique/SKILL.md", "---\nname: unique\ndescription: Unique skill\n---\nUnique.");
    const names = vi.fn(async (_pluginId?: string) => [] as string[]);
    const local = createCatalogService({ getStateRoot: () => path.join(root, "state"), getPluginRoot: () => path.join(root, "plugins"), git: fakeGit(), environmentSkillNames: names });
    try {
      const preview = await local.preview(source);
      expect(preview.replacing).toBe(false);
      expect(names.mock.calls).toEqual([[preview.id]]);
    } finally { await local.dispose(); }
  });
  it("blocks a bundle with no loadable components", async () => {
    await write("plugin.json", { name: "empty-bundle" });
    expect(await service.preview(source)).toMatchObject({ components: [], loadable: [], installable: false, blocked: "no-components" });
  });
  it("按文件去扩展名降级无文件头命令并拒绝有围栏的坏文件头", async () => {
    await write("plugin.json", { name: "mixed-commands", commands: "commands" });
    await write("commands/bare.command.md", "Run the review command.");
    await write("commands/named.md", "---\nname: custom-name\ndescription: Named command\n---\nNamed body.");
    await write("commands/broken.md", "---\nname: [unterminated\n---\nBroken.");
    expect(await service.preview(source)).toMatchObject({
      components: ["commands"], installable: true,
      loadable: [
        { kind: "command", file: "commands/bare.command.md", invocation: "/bare.command" },
        { kind: "command", file: "commands/named.md", invocation: "/custom-name" },
      ],
      skipped: [{ kind: "command", file: "commands/broken.md", reason: "frontmatter-unparseable" }],
    });
  });
  it("接受无文件头命令使用最终扩展名前的文件名作为调用名", async () => {
    await write("plugin.json", { name: "command-name", commands: "commands" });
    await write("commands/review.md", "Review the current changes.");
    expect(await service.preview(source)).toMatchObject({ components: ["commands"], loadable: [{ kind: "command", file: "commands/review.md", invocation: "/review" }], skipped: [], installable: true });
  });
  it("does not degrade a skill file without frontmatter", async () => {
    await write("plugin.json", { name: "bare-skill", skills: "skills" });
    await write("skills/review/SKILL.md", "Review the current changes.");
    expect(await service.preview(source)).toMatchObject({ components: [], loadable: [], installable: false, blocked: "no-components", skipped: [{ kind: "skill", file: "skills/review/SKILL.md", reason: "frontmatter-unparseable" }] });
  });
  it("reports an unreadable component with only its specific invalid-config reason", async () => {
    await write("plugin.json", { name: "unreadable-component", skills: "skills" });
    await write("skills/good/SKILL.md", "---\nname: good\ndescription: Good skill\n---\nGood.");
    const file = path.join(repo, "skills/private/SKILL.md");
    await write("skills/private/SKILL.md", "---\nname: private\ndescription: Private skill\n---\nPrivate.");
    const read = fs.readFile.bind(fs);
    filesystem.readFile.mockImplementation(async (...args: Parameters<typeof fs.readFile>) => {
      if (path.resolve(String(args[0])) === path.resolve(file)) throw Object.assign(new Error("simulated read failure"), { code: "EACCES" });
      return read(...args);
    });
    const preview = await inspectPlugin(repo);
    expect(preview).toMatchObject({ components: ["skills"], installable: true });
    expect(preview.skipped).toEqual([{ kind: "skill", file: "skills/private/SKILL.md", reason: "invalid-config" }]);
    expect(preview.loadable).toEqual([{ kind: "skill", file: "skills/good/SKILL.md", invocation: "/good" }]);
  });
  it("blocks required dependencies without dropping the legacy unsupported marker", async () => {
    await write("plugin.json", { name: "dependent", dependencies: ["required-package"], hooks: "./hooks.json" });
    await write("hooks.json", { hooks: { Stop: [{ hooks: [{ type: "command", command: "runner" }] }] } });
    expect(await service.preview(source)).toMatchObject({ components: ["hooks"], unsupported: ["dependencies"], installable: false, blocked: "required-dependency" });
  });
  it("blocks component paths that escape the package root", async () => {
    await write("plugin.json", { name: "escaping", skills: "../outside" });
    expect(await service.preview(source)).toMatchObject({ installable: false, blocked: "unsafe-path", skipped: [{ kind: "skills", file: undefined, reason: "unsafe-path" }] });
  });
  it("blocks symbolic links discovered by inspection", async () => {
    await write("plugin.json", { name: "linked-skill", skills: "skills" });
    await write("skills/real/SKILL.md", "---\nname: real\ndescription: Real skill\n---\nReal.");
    const target = path.join(root, "outside");
    await mkdir(target, { recursive: true });
    await symlink(target, path.join(repo, "skills/linked"), "junction");
    expect(await inspectPlugin(repo)).toMatchObject({ installable: false, blocked: "unsafe-path" });
  });
  it("expires a replaced preview token and leaves no downloaded tree after discard", async () => {
    await bundle();
    const first = await service.preview(source);
    const second = await service.preview(source);
    await expect(service.install(first.token)).rejects.toThrow("Install preview expired.");
    await service.discard(second.token);
    await expect(service.install(second.token)).rejects.toThrow("Install preview expired.");
    expect(await readdir(path.join(root, "state", "staging"))).toEqual([]);
  });
  it("更新替换与恢复均失败时只抛稳定句且不泄露备份路径", async () => {
    await bundle();
    const first = await service.preview(source);
    await service.install(first.token);
    const next = await service.preview(source);
    const rename = fs.rename.bind(fs);
    let payloadRenameFailed = false;
    filesystem.rename.mockImplementation(async (...args: Parameters<typeof fs.rename>) => {
      const sourcePath = path.resolve(String(args[0]));
      const targetPath = path.resolve(String(args[1]));
      if (!payloadRenameFailed && path.basename(sourcePath) === "payload" && targetPath === path.resolve(path.join(root, "plugins", first.id))) {
        payloadRenameFailed = true;
        throw new Error(`replacement failed at ${root}`);
      }
      if (path.basename(sourcePath) === "backup") throw new Error(`restoration failed at ${root}`);
      return rename(...args);
    });
    const error = await service.install(next.token).catch((reason: unknown) => reason);
    expect(error).toBeInstanceOf(Error);
    const message = (error as Error).message;
    expect(message).toBe("Update failed. The previous installation needs recovery.");
    expect(message).not.toMatch(/[\\/]/);
    expect(message).not.toContain("backup");
    expect(message).not.toContain(root);
    expect(payloadRenameFailed).toBe(true);
  });
  it("keeps the old installed tree and source-derived id when an update fails", async () => {
    await bundle();
    const first = await service.preview(source);
    await service.install(first.token);
    const installedFile = path.join(root, "plugins", first.id, "custom-skills/review/SKILL.md");
    const original = await readFile(installedFile, "utf8");
    await write("custom-skills/review/SKILL.md", "---\nname: review\ndescription: Updated\n---\nUpdated.");
    fail = true;
    await expect(service.preview(source)).rejects.toThrow("Network unavailable");
    expect(await readFile(installedFile, "utf8")).toBe(original);
    expect((await service.snapshot()).installed[0]).toMatchObject({ id: first.id, commit: "a".repeat(40) });
  });
  it("sweeps crash-left fetch directories but preserves installation backup directories", async () => {
    const staging = path.join(root, "state", "staging");
    for (const name of ["fetch-crash", ".install-backup", "keep"]) {
      await mkdir(path.join(staging, name), { recursive: true });
      await writeFile(path.join(staging, name, "marker"), "retained", "utf8");
    }
    await service.dispose();
    service = createCatalogService({ getStateRoot: () => path.join(root, "state"), getPluginRoot: () => path.join(root, "plugins"), git: fakeGit() });
    await write("plugin.json", { name: "sweep-probe" });
    const preview = await service.preview(source);
    const remaining = await readdir(staging);
    expect(remaining).not.toContain("fetch-crash");
    expect(remaining).toContain(".install-backup");
    expect(remaining).toContain("keep");
    await service.discard(preview.token);
    expect(await readdir(staging)).toEqual([".install-backup", "keep"]);
  });
  it("disposes a prepared checkout and rejects further work", async () => {
    await bundle(); await service.preview(source); await service.dispose();
    expect(await readdir(path.join(root, "state", "staging"))).toEqual([]);
    await expect(service.snapshot()).rejects.toThrow("closed");
  });
  it("schedules default market syncs in the background and settles them on a later snapshot", async () => {
    await write("marketplace.json", { name: "test", plugins: [{ name: "review-helper", source: "./" }] });
    const local = createCatalogService({ getStateRoot: () => path.join(root, "state"), getPluginRoot: () => path.join(root, "plugins"), git: fakeGit(), defaultMarkets: [{ title: "Default market", source }] });
    try {
      const first = await local.snapshot();
      expect(first.markets[0]).toMatchObject({ syncing: true, entries: [] });
      // A second snapshot queues behind the background sync, so it observes the settled state.
      const second = await local.snapshot();
      expect(second.markets[0].syncing).toBeUndefined();
      expect(second.markets[0].entries.map((row) => row.name)).toEqual(["review-helper"]);
      expect(second.markets[0].updatedAt).not.toBe("");
    } finally { await local.dispose(); }
  });
  it("keeps a sync failure browsable instead of blocking the first snapshot", async () => {
    fail = true;
    const local = createCatalogService({ getStateRoot: () => path.join(root, "state"), getPluginRoot: () => path.join(root, "plugins"), git: fakeGit(), defaultMarkets: [{ title: "Default market", source }] });
    try {
      const first = await local.snapshot();
      expect(first.markets[0]).toMatchObject({ syncing: true });
      const second = await local.snapshot();
      expect(second.markets[0].syncing).toBeUndefined();
      expect(second.markets[0].syncError).toBe("Network unavailable");
    } finally { await local.dispose(); }
  });
  it("reschedules a market whose persisted syncing flag was left by a previous run", async () => {
    await write("marketplace.json", { name: "test", plugins: [{ name: "review-helper", source: "./" }] });
    const stateRoot = path.join(root, "state");
    await mkdir(stateRoot, { recursive: true });
    await writeFile(path.join(stateRoot, "marketplaces.json"), JSON.stringify({ markets: [{ id: "stale", title: "Default market", source, updatedAt: "", syncing: true, entries: [] }], seededDefaults: ["stale"] }), "utf8");
    const local = createCatalogService({ getStateRoot: () => stateRoot, getPluginRoot: () => path.join(root, "plugins"), git: fakeGit(), defaultMarkets: [{ title: "Default market", source }] });
    try {
      await local.snapshot();
      const settled = await local.snapshot();
      expect(settled.markets).toHaveLength(1);
      expect(settled.markets[0].syncing).toBeUndefined();
      expect(settled.markets[0].entries.map((row) => row.name)).toEqual(["review-helper"]);
    } finally { await local.dispose(); }
  });
});
describe("Git source validation", () => {
  it("normalizes remote sources and rejects local paths, command options, credential URLs and traversal", () => {
    expect(normalizeSource({ url: "team/tools" }).url).toBe("https://github.com/team/tools.git");
    expect(normalizeSource({ url: "git@git.example.org:team/tools.git" }).url).toBe("ssh://git@git.example.org/team/tools.git");
    for (const url of ["file:///tmp/repo", "--upload-pack=bad", "https://user:secret@git.example.org/repo", "ext::command"]) expect(() => normalizeSource({ url })).toThrow();
    for (const subdir of ["../outside", "C:/outside", "/outside", "safe/../../outside"]) expect(() => normalizeSource({ ...source, path: subdir })).toThrow();
    expect(() => normalizeSource({ ...source, ref: "--upload-pack=bad" })).toThrow();
  });
});

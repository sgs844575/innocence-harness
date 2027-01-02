import { describe, expect, it, beforeEach, afterEach, vi } from "vitest";
import { mkdtempSync, mkdirSync, readFileSync, renameSync, symlinkSync, writeFileSync, rmSync } from "node:fs";
import { cp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createCatalogService } from "@innocenceharness/harness-plugin-catalog";
import { scanUserPlugins, nativeProbe, bundleProbe, claudeCodeProbe } from "./userPluginScan";

// EACCES 无法跨平台真实构造（Windows chmod 只置只读位、悬空 junction 又被
// 根级 isDirectory 过滤），故在 IO 缝上定向模拟单个子目录 readdir 失败。
const failReaddirFor = vi.hoisted(() => ({ dir: null as string | null }));
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    readdir: async (...args: Parameters<typeof actual.readdir>) => {
      const target = args[0];
      if (typeof target === "string" && target === failReaddirFor.dir) {
        throw Object.assign(new Error(`EACCES: permission denied, scandir '${target}'`), { code: "EACCES" });
      }
      return actual.readdir(...args);
    },
  };
});

let root: string;
beforeEach(() => { root = mkdtempSync(join(tmpdir(), "scanroot-")); });
afterEach(() => { rmSync(root, { recursive: true, force: true }); });

function plugin(id: string, pkg: Record<string, unknown>) {
  mkdirSync(join(root, id, "dist"), { recursive: true });
  writeFileSync(join(root, id, "package.json"), JSON.stringify(pkg), "utf8");
  writeFileSync(join(root, id, "dist", "index.js"), "export default {};", "utf8");
}

describe("claude-code format probe", () => {
  it("detects .claude-plugin layout and yields a format-marked descriptor", async () => {
    mkdirSync(join(root, "cc-tool", ".claude-plugin"), { recursive: true });
    writeFileSync(join(root, "cc-tool", ".claude-plugin", "plugin.json"),
      JSON.stringify({ name: "cc-tool", description: "An external tool" }), "utf8");
    mkdirSync(join(root, "cc-tool", "skills", "greet"), { recursive: true });
    writeFileSync(join(root, "cc-tool", "skills", "greet", "SKILL.md"), "---\nname: greet\n---\nhi", "utf8");
    mkdirSync(join(root, "cc-tool", "commands"), { recursive: true });
    writeFileSync(join(root, "cc-tool", "commands", "hello.md"), "hello cmd", "utf8"); // commands 目录
    const { descriptors, warnings } = await scanUserPlugins(root, [nativeProbe, claudeCodeProbe]);
    const cc = descriptors.find((d) => d.id === "cc-tool");
    expect(cc?.format).toBe("claude-code");
    expect(cc?.title).toBe("An external tool");
    expect(cc?.toggleable).toBe(true);
    expect(warnings).toEqual([]);
  });
  it("falls back through name when description is missing", async () => {
    mkdirSync(join(root, "cc-bare", ".claude-plugin"), { recursive: true });
    writeFileSync(join(root, "cc-bare", ".claude-plugin", "plugin.json"),
      JSON.stringify({ name: "cc-bare" }), "utf8");
    const { descriptors } = await scanUserPlugins(root, [nativeProbe, claudeCodeProbe]);
    expect(descriptors.find((d) => d.id === "cc-bare")?.title).toBe("cc-bare");
  });
  it("unparseable plugin.json degrades to a warning, not a crash", async () => {
    mkdirSync(join(root, "cc-bad", ".claude-plugin"), { recursive: true });
    writeFileSync(join(root, "cc-bad", ".claude-plugin", "plugin.json"), "{not json", "utf8");
    const { descriptors, warnings } = await scanUserPlugins(root, [nativeProbe, claudeCodeProbe]);
    expect(descriptors.find((d) => d.id === "cc-bad")).toBeUndefined();
    expect(warnings.some((w) => w.includes("cc-bad"))).toBe(true);
  });
  it("keeps native behavior unchanged with the extended probe list", async () => {
    plugin("native-tool", { name: "native-tool", description: "Native" }); // 复用测试文件现有 fixture 辅助
    const { descriptors } = await scanUserPlugins(root, [nativeProbe, claudeCodeProbe]);
    const native = descriptors.find((d) => d.id === "native-tool");
    expect(native?.format).toBeUndefined(); // native 不标 format（缺省即 native）
  });
});

describe("bundle manifest probe", () => {
  it("recognizes a root plugin.json as a bundle even beside a native package", async () => {
    plugin("root-bundle", { name: "native-name", description: "Native description" });
    writeFileSync(join(root, "root-bundle", "plugin.json"), JSON.stringify({ name: "standard-name", description: "Standard description" }), "utf8");
    const { descriptors, warnings } = await scanUserPlugins(root, [bundleProbe, nativeProbe]);
    expect(descriptors).toEqual([{ id: "root-bundle", dependencies: [], toggleable: true, title: "standard-name", format: "bundle" }]);
    expect(warnings).toEqual([]);
  });
  it("uses the same manifest precedence as catalog inspection", async () => {
    mkdirSync(join(root, "multi", ".codex-plugin"), { recursive: true });
    mkdirSync(join(root, "multi", ".claude-plugin"), { recursive: true });
    writeFileSync(join(root, "multi", "plugin.json"), JSON.stringify({ name: "root" }), "utf8");
    writeFileSync(join(root, "multi", ".claude-plugin", "plugin.json"), JSON.stringify({ name: "second" }), "utf8");
    writeFileSync(join(root, "multi", ".codex-plugin", "plugin.json"), JSON.stringify({ name: "first", interface: { displayName: "Chosen" } }), "utf8");
    const { descriptors } = await scanUserPlugins(root, [bundleProbe, nativeProbe]);
    expect(descriptors[0]).toMatchObject({ title: "Chosen", format: "bundle" });
  });
  it("keeps an invalid chosen manifest blocked instead of falling through", async () => {
    mkdirSync(join(root, "invalid", ".codex-plugin"), { recursive: true });
    writeFileSync(join(root, "invalid", ".codex-plugin", "plugin.json"), "{bad", "utf8");
    writeFileSync(join(root, "invalid", "plugin.json"), JSON.stringify({ name: "valid-root" }), "utf8");
    const { descriptors, warnings } = await scanUserPlugins(root, [bundleProbe, nativeProbe]);
    expect(descriptors).toEqual([]);
    expect(warnings).toContain("user plugin descriptor unreadable; skipped: invalid");
  });
});

describe("scanUserPlugins", () => {
  it("根目录缺失视作空清单，暂时无法读取时单独标记", async () => {
    expect(await scanUserPlugins(join(root, "missing"))).toEqual({ descriptors: [], warnings: [] });
    failReaddirFor.dir = root;
    try {
      expect(await scanUserPlugins(root)).toEqual({ descriptors: [], warnings: [], rootUnavailable: true });
    } finally {
      failReaddirFor.dir = null;
    }
  });
  it("discovers native-format plugins with title and agent-mode kind metadata", async () => {
    plugin("my-tool", { name: "my-tool", description: "My custom tool" });
    plugin("my-mode", { name: "my-mode", innocenceharness: { agentMode: { title: "My Mode", description: "Custom mode hint" } } });
    const { descriptors, warnings } = await scanUserPlugins(root);
    const tool = descriptors.find((d) => d.id === "my-tool");
    expect(tool?.title).toBe("My custom tool");
    expect(tool?.toggleable).toBe(true);
    const mode = descriptors.find((d) => d.id === "my-mode");
    expect(mode?.kind).toBe("agent-mode");
    expect(mode?.title).toBe("My Mode");
    expect(mode?.description).toBe("Custom mode hint");
    expect(warnings).toEqual([]);
  });
  it("skips and warns on dot-prefixed names and unknown formats with distinct messages", async () => {
    // 点前缀段名即使含合法 package.json（native 格式命中）也走 unsafe-name
    // 分支——与装载器/安装器谓词对齐，避免进开关空间后模块解析失败。
    plugin("..evil", { name: "..evil", description: "dot-dot prefix" });
    plugin(".hidden", { name: ".hidden", description: "hidden prefix" });
    mkdirSync(join(root, "empty-pkg"), { recursive: true }); // 无 package.json
    const { descriptors, warnings } = await scanUserPlugins(root);
    expect(descriptors).toEqual([]);
    expect(warnings).toContain("user plugin directory has unsafe name; skipped: ..evil");
    expect(warnings).toContain("user plugin directory has unsafe name; skipped: .hidden");
    expect(warnings).toContain("user plugin directory has no known format; skipped: empty-pkg");
  });
  it("downgrades a single unreadable subdirectory to a warning without losing other plugins", async () => {
    plugin("healthy", { name: "healthy", description: "Healthy plugin" });
    const locked = join(root, "locked");
    mkdirSync(locked, { recursive: true });
    failReaddirFor.dir = locked;
    try {
      const { descriptors, warnings } = await scanUserPlugins(root);
      expect(descriptors.map((d) => d.id)).toEqual(["healthy"]);
      expect(warnings).toEqual([`user plugin directory unreadable; skipped: locked`]);
    } finally {
      failReaddirFor.dir = null;
    }
  });
});

async function installHybrid() {
  plugin("widget", { name: "@team/plugin-widget", version: "1.0.0" });
  const original = join(root, "widget");
  const manifest = JSON.stringify({ id: "widget", client: true, title: "Widget" });
  writeFileSync(join(original, "manifest.json"), manifest, "utf8");
  writeFileSync(join(original, "dist", "client.js"), "export default () => {};", "utf8");
  const plugins = join(root, "plugins");
  const catalog = createCatalogService({
    getStateRoot: () => join(root, "state"),
    getPluginRoot: () => plugins,
    git: {
      async checkout(_source, destination) {
        await cp(original, join(destination, "plugins", "widget"), { recursive: true });
        return "a".repeat(40);
      },
    },
  });
  try {
    const preview = await catalog.preview({ url: "https://git.example.org/team/widgets.git", path: "./plugins/widget" });
    await catalog.install(preview.token);
    return { plugins, dir: join(plugins, preview.id), id: preview.id, manifest };
  } finally {
    await catalog.dispose();
  }
}

describe("受管混合插件", () => {
  it("安装后按生成的目录标识提供界面，保留原清单与后端入口", async () => {
    const { plugins, dir, id, manifest } = await installHybrid();
    const { descriptors, warnings } = await scanUserPlugins(plugins);
    expect(warnings).toEqual([]);
    expect(id).toMatch(/^installed-[a-f0-9]{16}$/);
    expect(descriptors).toEqual([{ id, dependencies: [], toggleable: true, title: "Widget", client: true }]);
    expect(readFileSync(join(dir, "manifest.json"), "utf8")).toBe(manifest);
  });

  it("目录名相似但回执损坏、来源不匹配或缺失时不启用异名清单", async () => {
    const { plugins, dir, id } = await installHybrid();
    const file = join(dir, ".installation.json");
    const receipt = JSON.parse(readFileSync(file, "utf8"));
    for (const invalid of [
      "{",
      JSON.stringify({ ...receipt, source: { ...receipt.source, path: "other" } }),
      JSON.stringify({ ...receipt, format: "bundle" }),
      JSON.stringify({ ...receipt, name: "other" }),
      undefined,
    ]) {
      if (invalid === undefined) rmSync(file);
      else writeFileSync(file, invalid, "utf8");
      const { descriptors } = await scanUserPlugins(plugins);
      expect(descriptors).toEqual([{ id, dependencies: [], toggleable: true, title: id }]);
    }
  });

  it("回执不能替代合法清单标识和真实入口", async () => {
    const { plugins, dir, manifest } = await installHybrid();
    const client = async () => (await scanUserPlugins(plugins)).descriptors[0]?.client;
    for (const id of ["../outside", ".hidden", " ", "notes.", "notes?query", null]) {
      writeFileSync(join(dir, "manifest.json"), JSON.stringify({ id, client: true }), "utf8");
      expect(await client()).toBeUndefined();
    }
    writeFileSync(join(dir, "manifest.json"), manifest, "utf8");
    const dist = join(dir, "dist");
    const outside = join(root, "outside");
    renameSync(dist, outside);
    symlinkSync(outside, dist, "junction");
    expect(await client()).toBeUndefined();
    rmSync(dist);
    renameSync(outside, dist);
    rmSync(join(dist, "index.js"));
    expect(await client()).toBeUndefined();
    writeFileSync(join(dist, "index.js"), "export default {};", "utf8");
    rmSync(join(dist, "client.js"));
    expect(await client()).toBeUndefined();
  });
});

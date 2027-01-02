// QA 独立验证（G-17 · 第二轮）：F-6 依赖纪律（规则 17）——解析门禁上移后
// plugin-skills 不再声明/导入 yaml；harness-skills 声明 yaml 且首个真实消费者
// 随改动落地；catalog 声明 harness-skills 且有真实导入点；锁文件与三个包的
// package.json 逐键一致；暂存注释不再把 yaml 归给 plugin-skills。
import { readFile, readdir } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const readJson = async (relative: string): Promise<Record<string, unknown>> =>
  JSON.parse(await readFile(path.join(root, relative), "utf8")) as Record<string, unknown>;
const deps = (manifest: Record<string, unknown>) => (manifest.dependencies ?? {}) as Record<string, string>;

async function sourceFiles(dir: string): Promise<string[]> {
  const out: string[] = [];
  for (const entry of await readdir(path.join(root, dir), { withFileTypes: true })) {
    const relative = `${dir}/${entry.name}`;
    if (entry.isDirectory()) out.push(...await sourceFiles(relative));
    else if (/\.(ts|tsx|js|mjs)$/.test(entry.name)) out.push(relative);
  }
  return out;
}
async function importsYaml(dir: string): Promise<string[]> {
  const hits: string[] = [];
  for (const file of await sourceFiles(dir)) {
    const text = await readFile(path.join(root, file), "utf8");
    if (/(?:from\s*|import\s*\(\s*|require\s*\(\s*)["']yaml["']/.test(text)) hits.push(file);
  }
  return hits;
}

describe("QA F-6 skill validation dependency discipline", () => {
  it("drops the orphan yaml declaration from plugin-skills and keeps no import site", async () => {
    const manifest = await readJson("packages/plugin-skills/package.json");
    expect(deps(manifest)).not.toHaveProperty("yaml");
    expect((manifest.devDependencies ?? {}) as Record<string, string>).not.toHaveProperty("yaml");
    expect(await importsYaml("packages/plugin-skills/src")).toEqual([]);
  });

  it("declares yaml in harness-skills with its first real consumer in the same tree", async () => {
    const manifest = await readJson("packages/harness-skills/package.json");
    expect(deps(manifest)).toHaveProperty("yaml");
    expect(await importsYaml("packages/harness-skills/src")).toEqual(["packages/harness-skills/src/skill-markdown.ts"]);
  });

  it("declares the workspace harness-skills dependency in the catalog with a real import site", async () => {
    const manifest = await readJson("packages/harness-plugin-catalog/package.json");
    expect(deps(manifest)).toHaveProperty("@innocenceharness/harness-skills");
    const text = await readFile(path.join(root, "packages/harness-plugin-catalog/src/metadata.ts"), "utf8");
    expect(text).toContain('from "@innocenceharness/harness-skills"');
    // 方向纪律：spine 不得反向依赖能力插件 plugin-skills。
    expect(deps(manifest)).not.toHaveProperty("@innocenceharness/plugin-skills");
  });

  it("keeps the lockfile entries consistent with the three package manifests", async () => {
    const lock = await readJson("package-lock.json");
    const packages = lock.packages as Record<string, { dependencies?: Record<string, string>; devDependencies?: Record<string, string> }>;
    for (const dir of ["packages/plugin-skills", "packages/harness-skills", "packages/harness-plugin-catalog"]) {
      const manifest = await readJson(`${dir}/package.json`);
      expect(packages[dir]?.dependencies ?? {}).toEqual(deps(manifest));
      expect(packages[dir]?.devDependencies ?? {}).toEqual((manifest.devDependencies ?? {}) as Record<string, string>);
    }
    expect(packages["packages/plugin-skills"]?.dependencies).not.toHaveProperty("yaml");
    expect(packages["packages/harness-skills"]?.dependencies).toHaveProperty("yaml");
    expect(packages["packages/harness-plugin-catalog"]?.dependencies).toHaveProperty("@innocenceharness/harness-skills");
  });

  it("keeps yaml whitelisted for staged dists and attributes it to harness-skills in the staging comment", async () => {
    const text = await readFile(path.join(root, "scripts/build-plugins.mjs"), "utf8");
    const external = /const EXTERNAL_RUNTIME_PACKAGES = \[([\s\S]*?)\]/.exec(text)?.[1] ?? "";
    expect(external).toContain('"yaml"');
    expect(text).toContain("harness-skills→yaml");
    expect(text).not.toContain("plugin-skills→yaml");
  });
});

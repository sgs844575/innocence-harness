// QA 独立验证（G-17）：D-6 长标识折行必须使用真实存在的 Tailwind 工具类。
// `overflow-wrap-anywhere` 不是 v4 工具类（静默不生成规则）；`wrap-anywhere`
// 才编译出 overflow-wrap: anywhere。这里用安装的 tailwindcss 实证编译，
// 并扫描 webview 源码确保无效类名不再出现（长名称/提交号折行，AC-7）。
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { compile } from "tailwindcss";

const sourceRoot = fileURLToPath(new URL("../", import.meta.url));

function sourceFiles(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const full = join(directory, entry.name);
    if (entry.isDirectory()) return sourceFiles(full);
    if (!entry.isFile() || !/\.tsx?$/.test(entry.name) || /\.test\.tsx?$/.test(entry.name)) return [];
    return [full];
  });
}

describe("QA wrap utility actually compiles (D-6)", () => {
  it("wrap-anywhere generates overflow-wrap: anywhere; overflow-wrap-anywhere generates nothing", async () => {
    const valid = await compile("@tailwind utilities;");
    const css = valid.build(["wrap-anywhere"]);
    expect(css).toContain(".wrap-anywhere");
    expect(css).toContain("overflow-wrap: anywhere");
    // 同一编译实例会累积已生成的候选，无效类名须用全新实例单独验证。
    const invalid = await compile("@tailwind utilities;");
    const none = invalid.build(["overflow-wrap-anywhere"]);
    expect(none).not.toContain(".overflow-wrap-anywhere");
    expect(none).not.toContain("overflow-wrap:");
  });

  it("no webview source uses the non-existent overflow-wrap-anywhere utility", () => {
    const violations = sourceFiles(sourceRoot).flatMap((file) => {
      const source = readFileSync(file, "utf8");
      return [...source.matchAll(/overflow-wrap-anywhere/g)].map(() => relative(sourceRoot, file));
    });
    expect(violations).toEqual([]);
  });

  it("the G-17 long-identifier surfaces carry the valid wrap utility", () => {
    for (const file of [
      "components/settings/SkillValidationDialog.tsx",
      "components/settings/plugins/PluginPreviewSummary.tsx",
      "components/settings/plugins/UninstallDialog.tsx",
    ]) {
      const source = readFileSync(join(sourceRoot, file), "utf8");
      expect(source, file).toContain("wrap-anywhere");
    }
  });
});

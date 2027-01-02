// QA 独立验证（G-17）：在开发者校验套件之外补齐边界与降级路径——
// 码点（非 UTF-16）长度计量、单文件/命令豁免、可选项缺省与非法、工具分类
// 的空格/双下划线文法，以及优先级解析里 blocked/disabled 永不生效。
import { describe, expect, it } from "vitest";
import {
  classifySkillTools,
  resolveSkillPriority,
  validateSkillFile,
  type SkillLayerEntry,
} from "../src";

const raw = (meta: string, body = "body") => `---\n${meta}\n---\n${body}`;
const codes = (input: Parameters<typeof validateSkillFile>[0]) =>
  validateSkillFile(input).diagnostics.map((diagnostic) => diagnostic.code);

describe("QA length boundaries are code points, not UTF-16 units", () => {
  it("keeps a 64-code-point astral name standard-length and advises at 65", () => {
    const name64 = "😀".repeat(64); // 128 UTF-16 units, 64 code points
    const at64 = validateSkillFile({ raw: raw(`name: ${name64}\ndescription: d`), entryName: name64, kind: "directory" });
    expect(at64.loadable).toBe(true);
    expect(at64.diagnostics.some((d) => d.code === "name-too-long")).toBe(false);
    const name65 = "😀".repeat(65);
    const at65 = validateSkillFile({ raw: raw(`name: ${name65}\ndescription: d`), entryName: name65, kind: "directory" });
    expect(at65.loadable).toBe(true);
    expect(at65.diagnostics).toContainEqual({ code: "name-too-long", field: "name", severity: "advice", length: 65, limit: 64 });
  });

  it("advises a 1025-code-point astral description with the code-point length", () => {
    const description = "😀".repeat(1025); // 2050 UTF-16 units, 1025 code points
    const result = validateSkillFile({ raw: raw(`name: a\ndescription: ${description}`), entryName: "a", kind: "directory" });
    expect(result.loadable).toBe(true);
    expect(result.diagnostics).toContainEqual({ code: "description-too-long", field: "description", severity: "advice", length: 1025, limit: 1024 });
  });

  it("reports the exact boundary lengths for ASCII fixtures", () => {
    const name = validateSkillFile({ raw: raw(`name: ${"a".repeat(65)}\ndescription: d`), entryName: "x", kind: "directory" });
    expect(name.diagnostics.find((d) => d.code === "name-too-long")).toMatchObject({ length: 65, limit: 64 });
    const description = validateSkillFile({ raw: raw(`name: a\ndescription: ${"d".repeat(1025)}`), entryName: "a", kind: "directory" });
    expect(description.diagnostics.find((d) => d.code === "description-too-long")).toMatchObject({ length: 1025, limit: 1024 });
  });
});

describe("QA optional fields and exemptions", () => {
  it("treats a whitespace-only required name or description as missing", () => {
    expect(validateSkillFile({ raw: raw("name: '   '\ndescription: d"), entryName: "x", kind: "directory" }).loadable).toBe(false);
    expect(validateSkillFile({ raw: raw("name: a\ndescription: '   '"), entryName: "a", kind: "directory" }).loadable).toBe(false);
  });

  it("exempts single-file and command entries from directory-name mismatch but still flags a mismatched directory", () => {
    const text = raw("name: actual\ndescription: d");
    expect(codes({ raw: text, entryName: "different", kind: "file" })).not.toContain("directory-name-mismatch");
    expect(codes({ raw: text, entryName: "different", kind: "command" })).not.toContain("directory-name-mismatch");
    expect(codes({ raw: text, entryName: "different", kind: "directory" })).toContain("directory-name-mismatch");
  });

  it("accepts an empty allowed-tools string or array without an invalid advice", () => {
    expect(validateSkillFile({ raw: raw("name: a\ndescription: d\nallowed-tools: ''"), entryName: "a", kind: "directory" }).facts.allowedTools).toEqual([]);
    expect(validateSkillFile({ raw: raw("name: a\ndescription: d\nallowed-tools: []"), entryName: "a", kind: "directory" }).facts.allowedTools).toEqual([]);
  });

  it("keeps a non-string compatibility and a mixed allowed-tools array as loadable advice", () => {
    const result = validateSkillFile({
      raw: raw("name: a\ndescription: d\ncompatibility: [x]\nallowed-tools: [Read, 7]"),
      entryName: "a", kind: "directory",
    });
    expect(result.loadable).toBe(true);
    expect(result.diagnostics).toEqual([
      { code: "compatibility-invalid", field: "compatibility", severity: "advice" },
      { code: "allowed-tools-invalid", field: "allowed-tools", severity: "advice" },
    ]);
    expect(result.facts.compatibility).toBeUndefined();
    expect(result.facts.allowedTools).toBeUndefined();
  });
});

describe("QA tool classification grammar", () => {
  const facts = { knownTools: ["Read"], declaredServices: ["docs"] };
  it("tolerates whitespace around the slash and the double-underscore service form", () => {
    expect(classifySkillTools(["docs / lookup", "docs/lookup", "mcp__docs__lookup"], facts)).toEqual([
      { name: "docs / lookup", availability: "unverified" },
      { name: "docs/lookup", availability: "unverified" },
      { name: "mcp__docs__lookup", availability: "unverified" },
    ]);
  });
  it("marks an undeclared service and an unknown builtin missing without touching the available tool", () => {
    expect(classifySkillTools(["Read", "other/lookup", "mcp__other__x", "Ghost"], facts)).toEqual([
      { name: "Read", availability: "available" },
      { name: "other/lookup", availability: "missing" },
      { name: "mcp__other__x", availability: "missing" },
      { name: "Ghost", availability: "missing" },
    ]);
  });
  it("returns an empty classification for an empty tool list", () => {
    expect(classifySkillTools([], facts)).toEqual([]);
  });
});

describe("QA priority resolution never promotes blocked or disabled rows", () => {
  const row = (id: string, name: string, overrides: Partial<SkillLayerEntry> = {}): SkillLayerEntry => ({
    id, name, description: `${name} description`, source: "project", file: `${id}/SKILL.md`,
    enabled: true, loadable: true, diagnostics: [], ...overrides,
  });
  it("lets the first enabled loadable row win across layers and shadows the rest", () => {
    const resolved = resolveSkillPriority([
      [row("project:review", "review")],
      [row("user:review", "review")],
      [row("plugin:review", "review", { source: "plugin" })],
    ]);
    expect(resolved.map((r) => r.state)).toEqual(["active", "shadowed", "shadowed"]);
    expect(resolved[1].shadowedBy).toBe("project:review");
    expect(resolved[2].shadowedBy).toBe("project:review");
  });
  it("skips a blocked winner and a disabled winner so the next eligible row takes over", () => {
    const resolved = resolveSkillPriority([
      [row("project:review", "review", { loadable: false })],
      [row("user:review", "review", { enabled: false })],
      [row("plugin:review", "review", { source: "plugin" })],
    ]);
    expect(resolved.map((r) => r.state)).toEqual(["blocked", "disabled", "active"]);
  });
  it("keeps every input row even when all layers are empty or all rows are blocked", () => {
    expect(resolveSkillPriority([[], []])).toEqual([]);
    const resolved = resolveSkillPriority([[row("a", "a", { loadable: false })], []]);
    expect(resolved).toHaveLength(1);
    expect(resolved[0].state).toBe("blocked");
  });
});

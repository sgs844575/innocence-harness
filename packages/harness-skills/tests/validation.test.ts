import { describe, expect, it } from "vitest";
import {
  classifySkillTools,
  resolveSkillPriority,
  validateSkillFile,
  type SkillLayerEntry,
} from "../src";

const raw = (meta: string, body = "body") => `---\n${meta}\n---\n${body}`;
const valid = raw("name: review\ndescription: Review guide");
const codes = (input: Parameters<typeof validateSkillFile>[0]) =>
  validateSkillFile(input).diagnostics.map((diagnostic) => diagnostic.code);

describe("validateSkillFile", () => {
  it("accepts a standard directory skill without diagnostics", () => {
    expect(validateSkillFile({ raw: valid, entryName: "review", kind: "directory" })).toEqual({
      facts: { name: "review", description: "Review guide", invocable: true },
      diagnostics: [], loadable: true,
    });
  });

  it.each([
    ["", "frontmatter-unparseable"],
    ["---\nname: [\n---\nbody", "frontmatter-unparseable"],
    ["no frontmatter", "frontmatter-unparseable"],
    [raw("description: d"), "name-missing"],
    [raw("name: ''\ndescription: d"), "name-missing"],
    [raw("name: 1\ndescription: d"), "name-missing"],
    [raw("name: a"), "description-missing"],
    [raw("name: a\ndescription: false"), "description-missing"],
    [raw("42"), "name-missing"],
    [raw("- a\n- b"), "name-missing"],
  ])("blocks only missing required fields or unparseable frontmatter", (text, code) => {
    const result = validateSkillFile({ raw: text, entryName: "entry", kind: "directory" });
    expect(result.loadable).toBe(false);
    expect(result.diagnostics).toContainEqual(expect.objectContaining({ code, severity: "error" }));
  });

  it("treats an unreadable file as unparseable without throwing", () => {
    expect(validateSkillFile({ raw: null, entryName: "review", kind: "directory" })).toMatchObject({
      facts: { invocable: false }, loadable: false,
      diagnostics: [{ code: "frontmatter-unparseable", field: "frontmatter", severity: "error" }],
    });
  });

  it("keeps legacy names loadable while reporting standard-format advice", () => {
    for (const name of ["quick_notes", "Guide"]) {
      const result = validateSkillFile({ raw: raw(`name: ${name}\ndescription: d`), entryName: name, kind: "directory" });
      expect(result.loadable).toBe(true);
      expect(result.facts).toMatchObject({ name, invocable: true });
      expect(result.diagnostics).toContainEqual({ code: "name-not-standard", field: "name", severity: "advice" });
    }
  });

  it("marks a non-round-tripping name as advice without blocking registration", () => {
    const result = validateSkillFile({
      raw: raw("name: guide.index\ndescription: d"), entryName: "guide.index", kind: "directory",
    });
    expect(result.loadable).toBe(true);
    expect(result.facts.invocable).toBe(false);
    expect(codes({ raw: raw("name: guide.index\ndescription: d"), entryName: "guide.index", kind: "directory" }))
      .toEqual(["name-not-standard", "invocation-unmatchable"]);
  });

  it("accepts names at 64 code points and advises at 65", () => {
    expect(codes({ raw: raw(`name: ${"a".repeat(64)}\ndescription: d`), entryName: "a".repeat(64), kind: "directory" }))
      .toEqual([]);
    const result = validateSkillFile({ raw: raw(`name: ${"a".repeat(65)}\ndescription: d`), entryName: "a".repeat(65), kind: "directory" });
    expect(result.loadable).toBe(true);
    expect(result.diagnostics).toContainEqual({ code: "name-too-long", field: "name", severity: "advice", length: 65, limit: 64 });
  });

  it("accepts descriptions at 1024 code points and advises at 1025", () => {
    expect(codes({ raw: raw(`name: a\ndescription: ${"d".repeat(1024)}`), entryName: "a", kind: "directory" }))
      .toEqual([]);
    expect(validateSkillFile({
      raw: raw(`name: a\ndescription: ${"d".repeat(1025)}`), entryName: "a", kind: "directory",
    }).diagnostics).toContainEqual({
      code: "description-too-long", field: "description", severity: "advice", length: 1025, limit: 1024,
    });
  });

  it("counts code points rather than UTF-16 code units", () => {
    expect(validateSkillFile({
      raw: raw(`name: a\ndescription: ${"😀".repeat(1024)}`), entryName: "a", kind: "directory",
    }).diagnostics).toEqual([]);
  });

  it("reports directory-name mismatch only for directory entries", () => {
    const text = raw("name: actual\ndescription: d");
    expect(codes({ raw: text, entryName: "folder", kind: "directory" })).toContain("directory-name-mismatch");
    expect(codes({ raw: text, entryName: "file", kind: "file" })).toEqual([]);
    expect(codes({ raw: text, entryName: "command", kind: "command" })).toEqual([]);
  });

  it("does not nag about absent optional fields", () => {
    const result = validateSkillFile({ raw: valid, entryName: "review", kind: "directory" });
    expect(result.facts.compatibility).toBeUndefined();
    expect(result.facts.allowedTools).toBeUndefined();
    expect(result.diagnostics).toEqual([]);
  });

  it("keeps invalid optional fields as advice", () => {
    const result = validateSkillFile({
      raw: raw("name: review\ndescription: d\ncompatibility: 7\nallowed-tools: { Read: true }"),
      entryName: "review", kind: "directory",
    });
    expect(result.loadable).toBe(true);
    expect(result.diagnostics).toEqual([
      { code: "compatibility-invalid", field: "compatibility", severity: "advice" },
      { code: "allowed-tools-invalid", field: "allowed-tools", severity: "advice" },
    ]);
  });

  it("accepts declared compatibility and both allowed-tools forms", () => {
    const comma = validateSkillFile({
      raw: raw("name: review\ndescription: d\ncompatibility: Runtime v2\nallowed-tools: Read, docs / lookup ,"),
      entryName: "review", kind: "directory",
    });
    expect(comma.diagnostics).toEqual([]);
    expect(comma.facts).toMatchObject({
      compatibility: "Runtime v2", allowedTools: ["Read", "docs / lookup"],
    });
    const array = validateSkillFile({
      raw: raw("name: review\ndescription: d\nallowed-tools: [Read, Bash]"),
      entryName: "review", kind: "directory",
    });
    expect(array.facts.allowedTools).toEqual(["Read", "Bash"]);
  });
});

describe("classifySkillTools", () => {
  const facts = { knownTools: ["Read", "Bash"], declaredServices: ["docs"] };

  it("marks exact built-in tools available", () => {
    expect(classifySkillTools(["Read"], facts)).toEqual([{ name: "Read", availability: "available" }]);
  });

  it("marks declared services unverified without probing them", () => {
    expect(classifySkillTools(["docs / lookup", "mcp__docs__lookup"], facts)).toEqual([
      { name: "docs / lookup", availability: "unverified" },
      { name: "mcp__docs__lookup", availability: "unverified" },
    ]);
  });

  it("marks unknown tools missing without affecting other tools", () => {
    expect(classifySkillTools(["Read", "unknown", "mcp__other__lookup"], facts)).toEqual([
      { name: "Read", availability: "available" },
      { name: "unknown", availability: "missing" },
      { name: "mcp__other__lookup", availability: "missing" },
    ]);
  });

  it("does not treat malformed service tokens as declared", () => {
    expect(classifySkillTools(["mcp__docs", "docs /", "/ lookup"], facts).every((tool) => tool.availability === "missing"))
      .toBe(true);
  });
});

describe("resolveSkillPriority", () => {
  const row = (id: string, name: string, overrides: Partial<SkillLayerEntry> = {}): SkillLayerEntry => ({
    id, name, description: `${name} description`, source: "project", file: `${id}/SKILL.md`,
    enabled: true, loadable: true, diagnostics: [], ...overrides,
  });

  it("lets the first enabled loadable row win and retains shadowed rows", () => {
    const resolved = resolveSkillPriority([[row("project:review", "review")], [row("user:review", "review")]]);
    expect(resolved.map(({ id, state, shadowedBy }) => ({ id, state, shadowedBy }))).toEqual([
      { id: "project:review", state: "active", shadowedBy: undefined },
      { id: "user:review", state: "shadowed", shadowedBy: "project:review" },
    ]);
  });

  it("lets a user row take over when the higher-priority row is disabled", () => {
    const resolved = resolveSkillPriority([
      [row("project:review", "review", { enabled: false })],
      [row("user:review", "review")],
    ]);
    expect(resolved.map((row) => row.state)).toEqual(["disabled", "active"]);
  });

  it("never lets blocked or disabled rows win", () => {
    const resolved = resolveSkillPriority([
      [row("project:review", "review", { loadable: false })],
      [row("user:review", "review", { enabled: false })],
      [row("plugin:review", "review", { source: "plugin" })],
      [row("builtin:review", "review", { source: "builtin" })],
    ]);
    expect(resolved.map((row) => row.state)).toEqual(["blocked", "disabled", "active", "shadowed"]);
    expect(resolved[3].shadowedBy).toBe("plugin:review");
  });

  it("handles empty layers without dropping any input row", () => {
    const entries = [row("a", "a"), row("b", "b")];
    expect(resolveSkillPriority([[], entries, []])).toEqual(entries.map((entry) => ({ ...entry, state: "active" })));
  });

  it("passes the managed directory id through every resolution state", () => {
    const resolved = resolveSkillPriority([
      [
        row("project:review/SKILL.md", "review", { managedId: "review" }),
        row("project:off/SKILL.md", "off", { managedId: "off", enabled: false }),
      ],
      [row("user:review/SKILL.md", "review", { managedId: "review" })],
    ]);
    expect(resolved.map((entry) => entry.managedId)).toEqual(["review", "off", "review"]);
  });
});

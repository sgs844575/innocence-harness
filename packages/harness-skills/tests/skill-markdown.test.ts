import { describe, expect, it } from "vitest";
import {
  isSkillInvocable,
  parseSkillFrontmatter,
  parseSkillMarkdown,
  SKILL_INVOCATION_RE,
} from "../src";

describe("skill markdown gate", () => {
  it("parses frontmatter and trims the body", () => {
    expect(parseSkillMarkdown("---\nname: a\ndescription: b\n---\n\n  body \n")).toEqual({
      name: "a", description: "b", body: "body",
    });
  });

  it("accepts CRLF fences and a final line without a newline", () => {
    expect(parseSkillMarkdown("---\r\nname: a\r\ndescription: b\r\n---\r\nbody")).toEqual({
      name: "a", description: "b", body: "body",
    });
  });

  it("returns null for malformed YAML or incomplete fences", () => {
    expect(parseSkillMarkdown("---\nname: [\n---\nbody")).toBeNull();
    expect(parseSkillMarkdown("just text")).toBeNull();
    expect(parseSkillMarkdown("---\nname: a\ndescription: b\nbody")).toBeNull();
  });

  it("returns null for empty or non-string required fields", () => {
    for (const text of [
      "---\ndescription: b\n---\nbody",
      "---\nname: ''\ndescription: b\n---\nbody",
      "---\nname: 42\ndescription: b\n---\nbody",
      "---\nname: a\ndescription: '   '\n---\nbody",
    ]) expect(parseSkillMarkdown(text)).toBeNull();
  });

  it("exposes frontmatter separately so validation can distinguish failures", () => {
    expect(parseSkillFrontmatter("---\nname: [\n---\nbody")).toEqual({ failure: "frontmatter-unparseable" });
    expect(parseSkillFrontmatter("---\nname: a\n---\nbody")).toEqual({
      meta: { name: "a" }, body: "body",
    });
  });

  it("uses one character class for invocation and invocability", () => {
    for (const name of ["review", "quick_notes", "Guide", "a-1"]) {
      expect(isSkillInvocable(name)).toBe(true);
      expect(SKILL_INVOCATION_RE.exec(`/${name} tail`)?.[1]).toBe(name);
    }
    for (const name of ["guide.index", "two words", "技能", "/review"]) {
      expect(isSkillInvocable(name)).toBe(false);
    }
  });
});

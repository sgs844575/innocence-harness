// QA 独立验证（G-17）：skillsValidationView 纯模块边界——调用入口守卫、
// 管理资格（对称范围门禁：project 行 ↔ 非空 target，user 行 ↔ null target，
// 原型 managed: same && !missing）、状态映射与诊断键选择。
import { describe, expect, it } from "vitest";
import type { SkillValidationRow } from "../../../../shared/skillSettingsIpc";
import { diagnosticReason, invocationLabel, isManagedSkill, skillResolution, skillStatus } from "./skillsValidationView";

const row = (overrides: Partial<SkillValidationRow> = {}): SkillValidationRow => ({
  id: "project:review/SKILL.md", name: "review", description: "Review changes", source: "project",
  file: "review/SKILL.md", enabled: true, loadable: true, diagnostics: [], state: "active", ...overrides,
});
const label = (key: string) => key;

describe("QA invocationLabel guards", () => {
  it("offers /name only for an active loadable round-tripping row", () => {
    expect(invocationLabel(row())).toBe("/review");
    expect(invocationLabel(row({ state: "shadowed" }))).toBeNull();
    expect(invocationLabel(row({ state: "disabled", enabled: false }))).toBeNull();
    expect(invocationLabel(row({ state: "blocked", loadable: false }))).toBeNull();
    expect(invocationLabel(row({ name: "" }))).toBeNull();
  });
  it("never presents a non-round-tripping name as a usable command", () => {
    expect(invocationLabel(row({ name: "guide.index", diagnostics: [{ code: "invocation-unmatchable", field: "name", severity: "advice" }] }))).toBeNull();
  });
});

describe("QA isManagedSkill scope gating", () => {
  it("gates management symmetrically: a row is manageable only in its own scope", () => {
    const project = row({ managedId: "review" });
    const user = row({ id: "user:review/SKILL.md", source: "user", managedId: "review" });
    // 四象限：project/user 行 × project/user 范围。
    expect(isManagedSkill(project, "/project")).toBe(true);
    // D-5：用户范围下项目行只读——managedId 指向项目根，写操作不得落到用户根。
    expect(isManagedSkill(project, null)).toBe(false);
    expect(isManagedSkill(user, null)).toBe(true);
    expect(isManagedSkill(user, "/project")).toBe(false);
  });
  it("denies rows without a managedId regardless of scope", () => {
    expect(isManagedSkill(row(), null)).toBe(false);
    expect(isManagedSkill(row(), "/project")).toBe(false);
    expect(isManagedSkill(row({ source: "plugin", pluginId: "team" }), null)).toBe(false);
    expect(isManagedSkill(row({ source: "command" }), null)).toBe(false);
    expect(isManagedSkill(row({ source: "file" }), null)).toBe(false);
    expect(isManagedSkill(row({ source: "builtin" }), null)).toBe(false);
  });
});

describe("QA status and reason mapping", () => {
  it("maps every resolution state to its own status key", () => {
    expect(skillStatus(row(), label).key).toBe("active");
    expect(skillStatus(row({ state: "shadowed" }), label).key).toBe("shadowed");
    expect(skillStatus(row({ state: "blocked", loadable: false }), label).key).toBe("blocked");
    expect(skillStatus(row({ state: "disabled", enabled: false }), label).key).toBe("disabled");
    expect(skillStatus(row({ state: "unimported", source: "external" }), label).key).toBe("unimported");
  });
  it("selects the length-suffixed diagnostic key only when length and limit are present", () => {
    expect(diagnosticReason({ code: "name-too-long", field: "name", severity: "advice", length: 65, limit: 64 }, label)).toBe("diagnostic.name-too-long.length");
    expect(diagnosticReason({ code: "name-too-long", field: "name", severity: "advice" }, label)).toBe("diagnostic.name-too-long");
    expect(diagnosticReason({ code: "frontmatter-unparseable", field: "frontmatter", severity: "error" }, label)).toBe("diagnostic.frontmatter-unparseable");
  });
  it("explains a plugin-off row through the plugin toggle, not the skill switch", () => {
    expect(skillResolution(row({ state: "disabled", enabled: false, source: "plugin", pluginId: "team" }), undefined, label)).toBe("validation.pluginOff");
    expect(skillResolution(row({ state: "disabled", enabled: false }), undefined, label)).toBe("validation.deactivated");
  });
});

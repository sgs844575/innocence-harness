// @vitest-environment jsdom
import { afterEach, expect, it } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { SkillValidationRow } from "../../../../shared/skillSettingsIpc";
import { SkillValidationDialog } from "./SkillValidationDialog";
import { createT } from "../../lib/i18n";
const label = (lang: string) => {
  const translate = createT(lang);
  return (key: string, values?: Record<string, string | number>) => {
    let text = translate(key.startsWith("settings.") ? key : `settings.skills.${key}`);
    for (const [name, value] of Object.entries(values ?? {})) text = text.replaceAll(`{${name}}`, String(value));
    return text;
  };
};
afterEach(cleanup);
const row: SkillValidationRow = { id: "project:guide", name: "guide.index", description: "Build a guide", source: "project", file: "skills/guide.index/SKILL.md", enabled: true, loadable: true, state: "active", compatibility: "Requires a project folder", allowedTools: [{ name: "Read", availability: "available" }, { name: "Index", availability: "missing" }, { name: "docs / lookup", availability: "unverified" }], diagnostics: [{ code: "invocation-unmatchable", field: "name", severity: "advice" }] };
it("puts runtime invocation first and keeps advice and tools separate in both locales", () => {
  const { rerender } = render(<SkillValidationDialog row={row} label={label("zh-CN")} onClose={() => {}} onViewActive={() => {}} />);
  let dialog = screen.getByRole("dialog", { name: "校验详情" });
  expect(dialog.textContent).not.toContain("调用方式");
  expect(dialog.textContent).not.toMatch(/settings\.skills\./);
  expect(dialog.textContent).toContain("调用入口无法匹配完整名称");
  expect(dialog.textContent).toContain("暂无法核实");
  expect(dialog.textContent).toContain("声明不会授予权限或运行探测命令");
  rerender(<SkillValidationDialog row={row} label={label("en-US")} onClose={() => {}} onViewActive={() => {}} />);
  dialog = screen.getByRole("dialog", { name: "Validation details" });
  expect(dialog.textContent).not.toContain("调用方式");
  expect(dialog.textContent).toContain("Unverified");
  expect(dialog.textContent).toContain("Approval settings still apply");
  fireEvent.keyDown(dialog, { key: "Escape" });
});
it("uses the active check for a valid row and renders every fact label in both locales", () => {
  const active: SkillValidationRow = { ...row, name: "review", state: "active", diagnostics: [], compatibility: undefined, allowedTools: undefined };
  const { rerender } = render(<SkillValidationDialog row={active} label={label("zh-CN")} onClose={() => {}} onViewActive={() => {}} />);
  let dialog = screen.getByRole("dialog", { name: "校验详情" });
  expect(dialog.querySelector("span.grid.size-9 svg")?.classList.contains("lucide-wand-sparkles")).toBe(true);
  expect(dialog.querySelector("[role=region] h2")?.nextElementSibling?.querySelector("svg")?.classList.contains("lucide-circle-check")).toBe(true);
  expect(dialog.textContent).not.toMatch(/settings\.skills\./);
  for (const text of ["来源", "文件", "目标环境", "调用方式", "文件与字段", "运行条件", "关闭"]) expect(dialog.textContent).toContain(text);
  rerender(<SkillValidationDialog row={active} label={label("en-US")} onClose={() => {}} onViewActive={() => {}} />);
  dialog = screen.getByRole("dialog", { name: "Validation details" });
  expect(dialog.textContent).not.toMatch(/settings\.skills\./);
  for (const text of ["Source", "File", "Target", "Invocation", "File and fields", "Requirements", "Close"]) expect(dialog.textContent).toContain(text);
});
it("renders the translated separation note when error and advice diagnostics coexist", () => {
  const mixed: SkillValidationRow = {
    ...row, name: "a".repeat(65), description: "", state: "blocked", loadable: false,
    compatibility: undefined, allowedTools: undefined,
    diagnostics: [
      { code: "description-missing", field: "description", severity: "error" },
      { code: "name-too-long", field: "name", severity: "advice", length: 65, limit: 64 },
    ],
  };
  const { rerender } = render(<SkillValidationDialog row={mixed} label={label("zh-CN")} onClose={() => {}} onViewActive={() => {}} />);
  let dialog = screen.getByRole("dialog", { name: "校验详情" });
  expect(dialog.textContent).not.toMatch(/settings\.skills\./);
  expect(dialog.textContent).toContain("格式提示与运行时结论分别呈现");
  expect(dialog.textContent).toContain("名称 65 超过 64 个字符");
  rerender(<SkillValidationDialog row={mixed} label={label("en-US")} onClose={() => {}} onViewActive={() => {}} />);
  dialog = screen.getByRole("dialog", { name: "Validation details" });
  expect(dialog.textContent).not.toMatch(/settings\.skills\./);
  expect(dialog.textContent).toContain("Format tips are separate from the runtime conclusion");
  expect(dialog.textContent).toContain("Name length 65 exceeds 64");
});
it("stacks tool explanations under names with right-aligned statuses", () => {
  render(<SkillValidationDialog row={row} label={label("en-US")} onClose={() => {}} onViewActive={() => {}} />);
  const dialog = screen.getByRole("dialog", { name: "Validation details" });
  const list = dialog.querySelector("ul[aria-label='allowed-tools']")!;
  expect(list.textContent).not.toMatch(/settings\./);
  const tools = [...list.querySelectorAll("li")];
  expect(tools).toHaveLength(3);
  for (const item of tools) {
    const code = item.querySelector("code")!;
    expect(code.classList.contains("sm:whitespace-nowrap")).toBe(true);
    expect(code.parentElement?.contains(item.querySelector("span"))).toBe(false);
    expect(item.querySelector("span")?.classList.contains("shrink-0")).toBe(true);
  }
});
it("puts a valid pass line inside the fields list without a duplicate fact", () => {
  const active: SkillValidationRow = { ...row, name: "review", diagnostics: [], compatibility: undefined, allowedTools: undefined };
  render(<SkillValidationDialog row={active} label={label("en-US")} onClose={() => {}} onViewActive={() => {}} />);
  const dialog = screen.getByRole("dialog", { name: "Validation details" });
  const fields = dialog.querySelector("ul[aria-label='File and fields']")!;
  expect(fields.querySelectorAll("li")).toHaveLength(2);
  expect(fields.textContent).toContain("Within the standard length limit.");
  expect(fields.querySelector("svg")?.classList.contains("lucide-circle-check")).toBe(true);
  expect(dialog.querySelector("dl")?.textContent).not.toContain("name · description");
  expect(dialog.querySelector("dt")?.textContent).toBe("Source");
});
it.each([
  ["zh-CN", "符合标准长度限制。"],
  ["en-US", "Within the standard length limit."],
] as const)("shows explicit length facts for fields exactly at the standard limit in %s", (lang, expectedCopy) => {
  const limitRow: SkillValidationRow = { ...row, name: "n".repeat(64), description: "d".repeat(1024), state: "active", diagnostics: [], compatibility: undefined, allowedTools: undefined };
  render(<SkillValidationDialog row={limitRow} label={label(lang)} onClose={() => {}} onViewActive={() => {}} />);
  const dialog = screen.getByRole("dialog");
  const fields = dialog.querySelector("ul[aria-label='File and fields'], ul[aria-label='文件与字段']")!;
  expect(fields.querySelectorAll("li")).toHaveLength(2);
  expect(fields.textContent).toContain("name · 64 / 64");
  expect(fields.textContent).toContain("description · 1,024 / 1,024");
  expect(fields.textContent).toContain(expectedCopy);
  expect(fields.textContent.match(new RegExp(expectedCopy.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "g"))).toHaveLength(2);
  for (const item of fields.querySelectorAll("li")) expect(item.querySelector("svg")?.classList.contains("lucide-circle-check")).toBe(true);
});

it.each(["project", "file", "command"] as const)("keeps the original length and warning for sanitized %s fields", (source) => {
  const long: SkillValidationRow = {
    ...row, source, name: "review", description: "d".repeat(1024),
    diagnostics: [{ code: "description-too-long", field: "description", severity: "advice", length: 1025, limit: 1024 }],
  };
  render(<SkillValidationDialog row={long} label={label("en-US")} onClose={() => {}} onViewActive={() => {}} />);
  const dialog = screen.getByRole("dialog");
  const fields = dialog.querySelector("ul[aria-label='File and fields']")!;
  const warning = screen.getByText("description · 1,025 / 1,024").closest("li")!;
  expect(warning.textContent).toContain("Description length 1025 exceeds 1024.");
  expect(warning.querySelector("svg")?.classList.contains("lucide-triangle-alert")).toBe(true);
  expect(fields.textContent?.match(/Description length/g)).toHaveLength(1);
  expect(fields.textContent).not.toContain("description · 1,024 / 1,024");
  expect(dialog.textContent).toContain("/review");
  if (source === "file") expect(fields.textContent).toContain("Single-file entry.");
  if (source === "command") expect(fields.textContent).toContain("The existing command invocation is preserved.");
});

it("uses the workspace name in the project target label", () => {
  const active: SkillValidationRow = { ...row, name: "review", source: "project", diagnostics: [], compatibility: undefined, allowedTools: undefined };
  render(<SkillValidationDialog row={active} label={label("en-US")} workspaceName="studio" onClose={() => {}} onViewActive={() => {}} />);
  expect(screen.getByRole("dialog").textContent).toContain("Project · studio");
});
it("shows safe long identifiers in full and only a runtime blocking reason for invalid front matter", () => {
  const blocked: SkillValidationRow = { ...row, name: "broken", state: "blocked", loadable: false, compatibility: undefined, allowedTools: undefined, diagnostics: [{ code: "frontmatter-unparseable", field: "frontmatter", severity: "error" }] };
  render(<SkillValidationDialog row={blocked} label={label("en-US")} onClose={() => {}} onViewActive={() => {}} />);
  const dialog = screen.getByRole("dialog", { name: "Validation details" });
  expect(dialog.textContent).toContain("The front matter or required fields prevent registration.");
  expect(dialog.textContent).toContain("Check delimiters and indentation");
  expect(dialog.textContent).not.toContain("/broken");
  expect(dialog.textContent).toContain("skills/guide.index/SKILL.md");
});

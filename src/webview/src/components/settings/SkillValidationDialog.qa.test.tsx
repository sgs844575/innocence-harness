// @vitest-environment jsdom
// QA 独立验证（G-17）：校验详情弹窗的状态图标与文案插值，对照签收原型。
// H-7 修正后的构图：方块 = WandSparkles（--color-selected 底），状态图标
// 在右侧状态文字旁（active=CircleCheck/done，advice=TriangleAlert/warn，
// blocked=CircleX/danger）。shadowWhy 与超长原因须插值，不得把
// {name}/{length}/{limit} 原样呈现给用户（AC-1/AC-2/AC-7）。
// 经真实 SkillsPanel + 生产 createT 渲染，覆盖实际插值管线。
import { afterEach, expect, it, vi } from "vitest";
import { useState } from "react";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { SkillValidationRow } from "../../../../shared/skillSettingsIpc";
import { SkillsPanel, type SkillsApi } from "./SkillsPanel";
import { SkillValidationDialog } from "./SkillValidationDialog";
import { createT } from "../../lib/i18n";
afterEach(cleanup);

const base: SkillValidationRow = { id: "project:review/SKILL.md", managedId: "review", name: "review", description: "Review changes", source: "project", file: "review/SKILL.md", enabled: true, loadable: true, state: "active", diagnostics: [] };
const api = (rows: SkillValidationRow[]): SkillsApi => ({
  subagentWorkspaces: vi.fn(async () => []),
  skillSettingsValidate: vi.fn(async () => ({ rows })),
  skillSettingsList: vi.fn(async () => []), skillSettingsEnable: vi.fn(async () => {}), skillSettingsRemove: vi.fn(async () => {}),
  skillSettingsDiscover: vi.fn(async () => []), skillSettingsImport: vi.fn(async () => {}), skillSettingsPlugins: vi.fn(async () => []),
});
const openDetails = async (name: string) => {
  fireEvent.click(await screen.findByRole("button", { name: new RegExp(`校验详情 · ${name}`) }));
  return screen.findByRole("dialog", { name: "校验详情" });
};
const blockIcon = (dialog: HTMLElement): SVGElement => dialog.querySelector("span.grid.size-9 svg") as SVGElement;
// H-7：状态图标位于正文首行 h2 之后的状态 span 内（头部标题不是 h2）。
const statusIcon = (dialog: HTMLElement): SVGElement =>
  dialog.querySelector("[role=region] h2")!.nextElementSibling!.querySelector("svg") as SVGElement;
const zh = (key: string) => createT("zh-CN")(key);

it("D-1/H-7 keeps a WandSparkles identity block and a green check beside the status text for a valid active skill", async () => {
  render(<SkillsPanel api={api([base])} t={zh} />);
  const dialog = await openDetails("review");
  expect(blockIcon(dialog).classList.contains("lucide-wand-sparkles")).toBe(true);
  const icon = statusIcon(dialog);
  expect(icon.classList.contains("lucide-circle-check")).toBe(true);
  expect(icon.classList.contains("lucide-circle-x")).toBe(false);
});

it("D-2 interpolates the shadowed-copy explanation instead of leaking {name}", async () => {
  const user: SkillValidationRow = { ...base, id: "user:review/SKILL.md", source: "user", state: "shadowed", shadowedBy: base.id };
  render(<SkillsPanel api={api([base, user])} t={zh} />);
  fireEvent.click(await screen.findByRole("button", { name: /校验详情 · review · 用户/ }));
  const dialog = await screen.findByRole("dialog", { name: "校验详情" });
  const text = dialog.textContent!;
  expect(text).not.toContain("{name}");
  expect(text).toContain("review 已由以下来源注册");
});

it("D-2 interpolates the over-length reason instead of leaking {length}/{limit}", async () => {
  const over: SkillValidationRow = { ...base, id: "project:over/SKILL.md", name: "a".repeat(65), diagnostics: [{ code: "name-too-long", field: "name", severity: "advice", length: 65, limit: 64 }] };
  render(<SkillsPanel api={api([over])} t={zh} />);
  const dialog = await openDetails("a".repeat(65));
  const text = dialog.textContent!;
  expect(text).not.toContain("{length}");
  expect(text).not.toContain("{limit}");
  expect(text).toContain("65");
  expect(text).toContain("64");
});

it("keeps the advice and blocked status glyphs correct beside the status text", () => {
  const label = (key: string) => createT("zh-CN")(key.startsWith("settings.") ? key : `settings.skills.${key}`);
  const advice: SkillValidationRow = { ...base, diagnostics: [{ code: "name-not-standard", field: "name", severity: "advice" }] };
  const { unmount } = render(<SkillValidationDialog row={advice} label={label} onClose={() => {}} onViewActive={() => {}} />);
  expect(statusIcon(screen.getByRole("dialog")).classList.contains("lucide-triangle-alert")).toBe(true);
  unmount();
  const blocked: SkillValidationRow = { ...base, state: "blocked", loadable: false, diagnostics: [{ code: "frontmatter-unparseable", field: "frontmatter", severity: "error" }] };
  render(<SkillValidationDialog row={blocked} label={label} onClose={() => {}} onViewActive={() => {}} />);
  expect(statusIcon(screen.getByRole("dialog")).classList.contains("lucide-circle-x")).toBe(true);
});

it("cycles Tab within the dialog and returns focus to the invoking row on Escape", async () => {
  const trigger = document.createElement("button");
  document.body.appendChild(trigger);
  trigger.focus();
  const label = (key: string) => createT("zh-CN")(key.startsWith("settings.") ? key : `settings.skills.${key}`);
  // 受控宿主：与生产一致，onClose 卸载弹窗，returnFocus 归还焦点。
  function Host(): React.JSX.Element | null {
    const [open, setOpen] = useState(true);
    if (!open) return null;
    return <SkillValidationDialog row={{ ...base, shadowedBy: "user:review/SKILL.md" }} label={label} onClose={() => setOpen(false)} onViewActive={() => {}} returnFocus={trigger} />;
  }
  render(<Host />);
  const dialog = await screen.findByRole("dialog");
  const focusables = Array.from(dialog.querySelectorAll<HTMLElement>("button, [tabindex='0']")).filter((el) => !el.hasAttribute("disabled"));
  expect(focusables.length).toBeGreaterThan(1);
  const first = focusables[0];
  const last = focusables[focusables.length - 1];
  last.focus();
  fireEvent.keyDown(last, { key: "Tab" });
  await waitFor(() => expect(dialog.contains(document.activeElement)).toBe(true));
  first.focus();
  fireEvent.keyDown(first, { key: "Tab", shiftKey: true });
  await waitFor(() => expect(dialog.contains(document.activeElement)).toBe(true));
  fireEvent.keyDown(dialog, { key: "Escape" });
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  await waitFor(() => expect(document.activeElement).toBe(trigger));
  trigger.remove();
});

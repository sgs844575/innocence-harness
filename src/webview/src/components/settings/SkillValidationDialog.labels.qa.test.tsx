// @vitest-environment jsdom
// QA 独立验证（G-17）：D-3 校验详情弹窗在生产 createT 下把字典键原样
// 渲染成事实标签/标题（source/file/environment/call/fields/requirements/close）。
// 词典把这些键放在 validation.* 下，组件却调用裸键 → 用户看到 settings.skills.*。
// 开发者套件用回落裸键的 t 且只断言取值，掩盖了此问题（AC-1/AC-7）。
import { afterEach, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { SkillValidationRow } from "../../../../shared/skillSettingsIpc";
import { SkillsPanel, type SkillsApi } from "./SkillsPanel";
import { createT } from "../../lib/i18n";
afterEach(cleanup);
const base: SkillValidationRow = { id: "project:review/SKILL.md", managedId: "review", name: "review", description: "Review changes", source: "project", file: "review/SKILL.md", enabled: true, loadable: true, state: "active", diagnostics: [] };
const api = (rows: SkillValidationRow[]): SkillsApi => ({ subagentWorkspaces: vi.fn(async () => []), skillSettingsValidate: vi.fn(async () => ({ rows })), skillSettingsList: vi.fn(async () => []), skillSettingsEnable: vi.fn(async () => {}), skillSettingsRemove: vi.fn(async () => {}), skillSettingsDiscover: vi.fn(async () => []), skillSettingsImport: vi.fn(async () => {}), skillSettingsPlugins: vi.fn(async () => []) });
const open = async (rows: SkillValidationRow[], lang: string) => {
  render(<SkillsPanel api={api(rows)} t={(key) => createT(lang)(key)} />);
  fireEvent.click(await screen.findByRole("button", { name: new RegExp(`校验详情 · ${rows[0].name}|Validation details · ${rows[0].name}`) }));
  return screen.findByRole("dialog");
};

it("D-3 renders no raw dictionary keys in the zh validation dialog", async () => {
  const dialog = await open([base], "zh-CN");
  expect(dialog.textContent).not.toMatch(/settings\.skills\./);
  // 事实标签应使用签收文案。
  expect(dialog.textContent).toContain("来源");
  expect(dialog.textContent).toContain("文件");
  expect(dialog.textContent).toContain("目标环境");
  expect(dialog.textContent).toContain("调用方式");
  expect(dialog.textContent).toContain("文件与字段");
  expect(dialog.textContent).toContain("运行条件");
});

it("D-3 renders no raw dictionary keys in the en validation dialog", async () => {
  const dialog = await open([base], "en-US");
  expect(dialog.textContent).not.toMatch(/settings\.skills\./);
  expect(dialog.textContent).toContain("Source");
  expect(dialog.textContent).toContain("File");
  expect(dialog.textContent).toContain("Target");
  expect(dialog.textContent).toContain("Invocation");
});

it("D-3 renders translated target labels for every non-project/user source", async () => {
  for (const source of ["plugin", "builtin", "command", "file", "external"] as const) {
    const row: SkillValidationRow = { ...base, id: `${source}:x`, source, managedId: undefined, pluginId: source === "plugin" ? "team" : undefined };
    const { unmount } = render(<SkillsPanel api={api([row])} t={(key) => createT("zh-CN")(key)} />);
    fireEvent.click(await screen.findByRole("button", { name: new RegExp(`校验详情 · ${row.name}`) }));
    const dialog = await screen.findByRole("dialog");
    expect(dialog.textContent, `source=${source}`).not.toMatch(/settings\.skills\./);
    unmount();
    cleanup();
  }
});

it("D-3 residual: the format-separate note renders translated copy when error and advice coexist", async () => {
  // description-missing（error）+ name-too-long（advice）触发混排提示行。
  const mixed: SkillValidationRow = {
    ...base, id: "project:over/SKILL.md", name: "a".repeat(65), description: "", state: "blocked", loadable: false,
    diagnostics: [
      { code: "description-missing", field: "description", severity: "error" },
      { code: "name-too-long", field: "name", severity: "advice", length: 65, limit: 64 },
    ],
  };
  const dialog = await open([mixed], "zh-CN");
  expect(dialog.textContent).not.toMatch(/settings\.skills\./);
  expect(dialog.textContent).toContain("格式提示与运行时结论分别呈现");
});

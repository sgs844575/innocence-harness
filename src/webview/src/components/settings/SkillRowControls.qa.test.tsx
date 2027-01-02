// @vitest-environment jsdom
// QA 独立验证（G-17 · 第三轮）：F-17 行操作门禁——开关与删除只出现在
// 「已传 actions 且 isManagedSkill(row, target) 为真」的行上；可选 actions 对象
// 替代裸布尔 managed。AvailableSkills 严格只读：即便行自带 managedId 且
// AvailableSkills 内部固定 target={null}（使 isManagedSkill 对 user 行为真），
// 也不得出现开关、删除或确认/取消按钮。SkillsPanel 在两个范围下对称成立。
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { SkillValidationRow } from "../../../../shared/skillSettingsIpc";
import { createT } from "../../lib/i18n";
import { SkillValidationRowView, type SkillValidationActions } from "./SkillValidationRow";
import { AvailableSkills } from "./AvailableSkills";
import { SkillsPanel, type SkillsApi } from "./SkillsPanel";
import { isManagedSkill } from "./skillsValidationView";

afterEach(cleanup);

const userManaged: SkillValidationRow = {
  id: "user:notes/SKILL.md", managedId: "notes", name: "notes", description: "User notes", source: "user",
  file: "notes/SKILL.md", enabled: true, loadable: true, diagnostics: [], state: "active",
};
const projectManaged: SkillValidationRow = {
  id: "project:review/SKILL.md", managedId: "review", name: "review", description: "Project review", source: "project",
  file: "review/SKILL.md", enabled: true, loadable: true, diagnostics: [], state: "active",
};
const projectFile: SkillValidationRow = {
  id: "project:single.md", name: "single", description: "Single file", source: "project",
  file: "single.md", enabled: true, loadable: true, diagnostics: [], state: "active",
};
const pluginRow: SkillValidationRow = {
  id: "plugin:docs:skills/guide/SKILL.md", name: "guide", description: "Plugin guide", source: "plugin", pluginId: "docs",
  file: "skills/guide/SKILL.md", enabled: true, loadable: true, diagnostics: [], state: "active",
};

const actionsOf = (overrides: Partial<SkillValidationActions> = {}): SkillValidationActions => ({
  deleting: false, onToggle: vi.fn(), onDelete: vi.fn(), onConfirmDelete: vi.fn(), onCancelDelete: vi.fn(), ...overrides,
});

function expectNoRowControls(scope: HTMLElement): void {
  expect(scope.querySelector('[role="switch"]')).toBeNull();
  expect(within(scope).queryByRole("switch")).toBeNull();
  const buttons = within(scope).queryAllByRole("button").map((button) => ({
    label: button.getAttribute("aria-label") ?? "",
    text: button.textContent ?? "",
  }));
  for (const button of buttons) {
    expect(button.label, `unexpected delete/switch button label: ${button.label}`).not.toMatch(/删除|停用 |启用 |Delete |Disable |Enable /);
    expect(button.text.trim(), `unexpected confirm/cancel button text: ${button.text}`).not.toMatch(/^(确认删除|取消|Confirm deletion|Cancel)$/);
  }
}

const zhLabel = (key: string) => createT("zh-CN")(key.startsWith("settings.") ? key : `settings.skills.${key}`);
const enLabel = (key: string) => createT("en-US")(key.startsWith("settings.") ? key : `settings.skills.${key}`);

describe("QA F-17 SkillValidationRowView gates controls on actions AND isManagedSkill", () => {
  it("renders no controls when actions is omitted, even for a managed row in its own scope", () => {
    expect(isManagedSkill(userManaged, null)).toBe(true);
    render(<SkillValidationRowView row={userManaged} target={null} label={zhLabel} busy={false} onDetails={vi.fn()} />);
    expect(screen.getByTestId("skill-validation-row")).toHaveAttribute("data-skill-id", "user:notes/SKILL.md");
    expectNoRowControls(screen.getByTestId("skill-validation-row"));
  });

  it("renders switch and delete only for a managed row of the selected scope and fires callbacks", () => {
    const actions = actionsOf();
    const { unmount } = render(<SkillValidationRowView row={projectManaged} target="/project" label={zhLabel} busy={false} actions={actions} onDetails={vi.fn()} />);
    const row = screen.getByTestId("skill-validation-row");
    fireEvent.click(within(row).getByRole("switch", { name: "停用 review" }));
    expect(actions.onToggle).toHaveBeenCalledWith(false);
    fireEvent.click(within(row).getByRole("button", { name: "删除 review" }));
    expect(actions.onDelete).toHaveBeenCalledTimes(1);

    // deleting=true 时显示确认/取消，替换开关与删除。
    unmount();
    render(<SkillValidationRowView row={projectManaged} target="/project" label={zhLabel} busy={false} actions={{ ...actions, deleting: true }} onDetails={vi.fn()} />);
    const deletingRow = screen.getByTestId("skill-validation-row");
    expect(within(deletingRow).queryByRole("switch")).toBeNull();
    expect(within(deletingRow).queryByRole("button", { name: "删除 review" })).toBeNull();
    fireEvent.click(within(deletingRow).getByRole("button", { name: "确认删除" }));
    expect(actions.onConfirmDelete).toHaveBeenCalledTimes(1);
    fireEvent.click(within(deletingRow).getByRole("button", { name: "取消" }));
    expect(actions.onCancelDelete).toHaveBeenCalledTimes(1);
  });

  it("renders no controls even with actions and deleting=true when target or managedId mismatches", () => {
    const cases: Array<[SkillValidationRow, string | null]> = [
      [projectManaged, null], // 项目行在全局（用户）范围
      [userManaged, "/project"], // 用户行在项目范围
      [projectFile, "/project"], // 同范围但无 managedId
      [pluginRow, null], // 插件来源即便伪造 managedId 也不可管理
      [{ ...pluginRow, managedId: "guide" }, null],
    ];
    for (const [row, target] of cases) {
      expect(isManagedSkill(row, target)).toBe(false);
      const { unmount } = render(<SkillValidationRowView row={row} target={target} label={zhLabel} busy={false} actions={actionsOf({ deleting: true })} onDetails={vi.fn()} />);
      expectNoRowControls(screen.getByTestId("skill-validation-row"));
      unmount();
    }
  });
});

describe("QA F-17 AvailableSkills is strictly read-only", () => {
  it.each([["zh-CN"], ["en-US"]] as const)("renders zero switches, deletes, confirms or cancels even for rows carrying managedId in %s", (lang) => {
    const label = lang === "zh-CN" ? zhLabel : enLabel;
    const t = createT(lang);
    const skills = [userManaged, projectManaged, pluginRow, { ...pluginRow, id: "plugin:other:x", name: "other", managedId: "other" }];
    // 前提：userManaged 在 AvailableSkills 内部使用的 target={null} 下 isManagedSkill 为 true。
    expect(isManagedSkill(skills[0]!, null)).toBe(true);
    const onDetails = vi.fn();
    // 连同旧契约（managed / actions）作为额外属性一并塞入，确认组件既不消费也不透传。
    const legacyActions = actionsOf();
    const legacyExtras = { managed: true, actions: legacyActions } as Record<string, unknown>;
    render(<AvailableSkills skills={skills} query="" label={label} busy={false} onDetails={onDetails} {...(legacyExtras as object)} />);
    const section = screen.getByRole("region", { name: t("settings.skills.otherSources") });
    expect(within(section).getAllByTestId("skill-validation-row")).toHaveLength(4);
    expectNoRowControls(section);
    expect(legacyActions.onToggle).not.toHaveBeenCalled();
    expect(legacyActions.onDelete).not.toHaveBeenCalled();
    // 详情按钮仍然可用（只读不牺牲查看详情）。
    fireEvent.click(within(section).getAllByRole("button")[0]!);
    expect(onDetails).toHaveBeenCalledWith(skills[0]);
  });
});

function fakeSkillsApi(rows: SkillValidationRow[]): SkillsApi {
  return {
    subagentWorkspaces: vi.fn(async () => [{ root: "/project", name: "Project" }]),
    skillSettingsValidate: vi.fn(async () => ({ rows })),
    skillSettingsList: vi.fn(async () => []), skillSettingsEnable: vi.fn(async () => undefined), skillSettingsRemove: vi.fn(async () => undefined),
    skillSettingsDiscover: vi.fn(async () => []), skillSettingsImport: vi.fn(async () => undefined),
    skillSettingsPlugins: vi.fn(async () => []),
  };
}

const selectScope = async (lang: "zh-CN" | "en-US", option: "Project" | "用户" | "User") => {
  const t = createT(lang);
  fireEvent.click(screen.getByRole("button", { name: t("settings.skills.scope") }));
  fireEvent.click(await screen.findByRole("button", { name: option }));
};

describe("QA F-17 SkillsPanel shows controls only on managed rows of the selected scope", () => {
  it("user scope: only user managed rows carry switch/delete; other sources and plugin groups are strictly read-only", async () => {
    const t = createT("zh-CN");
    const bridge = fakeSkillsApi([projectManaged, userManaged, projectFile, pluginRow]);
    render(<SkillsPanel api={bridge} t={t} />);
    await screen.findByText("notes");

    const installedList = screen.getByRole("list", { name: "已安装" });
    expect(within(installedList).getAllByTestId("skill-validation-row")).toHaveLength(1);
    expect(within(installedList).getByRole("switch", { name: "停用 notes" })).toBeTruthy();
    expect(within(installedList).getByRole("button", { name: "删除 notes" })).toBeTruthy();
    expect(within(installedList).queryByRole("button", { name: "删除 review" })).toBeNull();

    // 删除确认/取消流程：取消不发写 IPC，确认发 (null, managedId)。
    fireEvent.click(within(installedList).getByRole("button", { name: "删除 notes" }));
    expect(within(installedList).getByRole("button", { name: "确认删除" })).toBeTruthy();
    fireEvent.click(within(installedList).getByRole("button", { name: "取消" }));
    expect(within(installedList).queryByRole("button", { name: "确认删除" })).toBeNull();
    expect(bridge.skillSettingsRemove).not.toHaveBeenCalled();
    fireEvent.click(within(installedList).getByRole("button", { name: "删除 notes" }));
    fireEvent.click(within(installedList).getByRole("button", { name: "确认删除" }));
    await waitFor(() => expect(bridge.skillSettingsRemove).toHaveBeenCalledWith(null, "notes"));

    const otherSection = screen.getByRole("region", { name: "其他来源" });
    expect(otherSection.textContent).toContain("review");
    expect(otherSection.textContent).toContain("single");
    expectNoRowControls(otherSection);
    const pluginSection = screen.getByTestId("skills-plugin-groups");
    expect(pluginSection.textContent).toContain("guide");
    expectNoRowControls(pluginSection);
  });

  it("project scope: project managed row is editable while the user managed row lands read-only in AvailableSkills", async () => {
    const t = createT("en-US");
    const bridge = fakeSkillsApi([projectManaged, userManaged, projectFile, pluginRow]);
    render(<SkillsPanel api={bridge} t={t} />);
    await screen.findByText("notes");
    await selectScope("en-US", "Project");
    await waitFor(() => expect(bridge.skillSettingsValidate).toHaveBeenLastCalledWith("/project"));

    const installedList = screen.getByRole("list", { name: t("settings.skills.installed") });
    expect(within(installedList).getAllByTestId("skill-validation-row")).toHaveLength(1);
    expect(within(installedList).getByRole("switch", { name: "Disable review" })).toBeTruthy();
    fireEvent.click(within(installedList).getByRole("switch", { name: "Disable review" }));
    await waitFor(() => expect(bridge.skillSettingsEnable).toHaveBeenCalledWith("/project", "review", false));

    // 用户受管行落入 AvailableSkills（内部 target={null} 使其 isManagedSkill 为真），
    // 若 AvailableSkills 误传 actions，开关与删除就会在这里复现。
    expect(isManagedSkill(userManaged, null)).toBe(true);
    const otherSection = screen.getByRole("region", { name: t("settings.skills.otherSources") });
    expect(otherSection.textContent).toContain("notes");
    expect(otherSection.textContent).toContain("notes");
    expectNoRowControls(otherSection);
    expect(screen.queryByRole("button", { name: "Delete notes" })).toBeNull();
    expectNoRowControls(screen.getByTestId("skills-plugin-groups"));
  });
});

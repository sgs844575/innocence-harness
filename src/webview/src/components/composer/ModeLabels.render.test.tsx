// @vitest-environment jsdom
// F4 渲染守护：现有组件测试用回显键的 t，发现不了标签回归（需求 4.3）。
// 这里用真实字典 createT 渲染两个选择器与共用同一组权限键的首启弹窗/常规设置，
// 断言界面上实际出现的标签与说明：plan 在权限选择器是「计划模式」、在智能体模式
// 选择器是「规划助手」；9 个内置模式行取字典值而非目录原文；skills-creator 不回落裸 id。
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentModeInfo, HarnessSettings } from "../../../../shared/ipc";
import { createT, enUS, zhCN } from "../../lib/i18n";
import { BUILTIN_AGENT_MODE_IDS } from "../../lib/builtinAgentModes";
import { AgentModePicker } from "./AgentModePicker";
import { PermissionModePicker } from "./PermissionModePicker";
import { GeneralPanel } from "../settings/GeneralPanel";
import { OnboardingDialog } from "../onboarding/OnboardingDialog";

afterEach(cleanup);

const LOCALES = [
  { locale: "zh-CN", dict: zhCN, permission: "权限", agent: "Agent 模式", permissionRow: "默认权限模式" },
  { locale: "en-US", dict: enUS, permission: "Permissions", agent: "Agent mode", permissionRow: "Default permission mode" },
] as const;

const PERMISSION_LABELS: Record<string, [string, string]> = {
  ask: ["变更前确认", "Confirm changes"],
  auto: ["自动编辑", "Auto edit"],
  plan: ["计划模式", "Plan mode"],
  full: ["完全访问", "Full access"],
};
const PERMISSION_DESCS: Record<string, [string, string]> = {
  ask: ["没有被规则放行的调用都会先问你，包括读取文件。", "Asks before any call no rule allows, even file reads."],
  auto: ["未命中规则的调用自动放行，含命令执行；拒绝规则仍生效。", "No prompts, even for commands. Deny rules apply."],
  plan: ["批准前只读：先出计划，经你批准后才开始改动。", "Read-only until you approve a plan."],
  full: ["不再询问，并且不执行任何拒绝规则。请谨慎使用。", "No confirmations; deny rules not applied. Use with care."],
};
const AGENT_PLAN: [string, string] = ["规划助手", "Planner"];
const SKILLS_CREATOR: [string, string] = ["技能创建", "Skill Creation"];
const SKILLS_CREATOR_DESC: [string, string] = ["编写和验证可复用的技能。", "Create and validate reusable skills."];

/** 目录原文故意与字典不同：证明渲染取字典而非回落。 */
const rawModes: AgentModeInfo[] = BUILTIN_AGENT_MODE_IDS.map((id) => ({
  id,
  title: `raw-title-${id}`,
  description: `raw-desc-${id}`,
})) as AgentModeInfo[];

const settings = {
  profiles: [],
  activeProfileId: "",
  activeModel: "",
  workspaceRoot: "",
  permissionMode: "ask",
} as unknown as HarnessSettings;

function openPermissionPicker(locale: string) {
  const t = createT(locale);
  render(<PermissionModePicker t={t} value="ask" onChange={vi.fn()} />);
  fireEvent.click(screen.getByRole("button", { name: t("permission.mode") }));
  return within(document.querySelector("[data-radix-popper-content-wrapper]")!);
}
function openAgentPicker(locale: string, value = "plan") {
  const t = createT(locale);
  render(<AgentModePicker t={t} modes={rawModes} value={value} onChange={vi.fn()} />);
  fireEvent.click(screen.getByRole("button", { name: t("agentMode") }));
  return within(document.querySelector("[data-radix-popper-content-wrapper]")!);
}
describe("F4 真实字典渲染守护", () => {
  it.each(LOCALES)("$locale 权限弹层渲染四个固定标签与终稿说明", ({ locale, dict }) => {
    const popup = openPermissionPicker(locale);
    const i = locale === "zh-CN" ? 0 : 1;
    for (const id of ["ask", "auto", "plan", "full"] as const) {
      expect(popup.getByText(PERMISSION_LABELS[id][i]), `label ${id}`).toBeTruthy();
      expect(popup.getByText(PERMISSION_DESCS[id][i]), `desc ${id}`).toBeTruthy();
    }
    // 渲染值与字典终稿一致（防守卫与字典脱节）。
    for (const id of ["ask", "auto", "plan", "full"] as const) {
      expect(popup.getByText(dict[`permission.mode.${id}.desc`])).toBeTruthy();
    }
  });

  it.each(LOCALES)("$locale 智能体弹层 9 行取字典标题与说明，不回落目录原文", ({ locale, dict }) => {
    const popup = openAgentPicker(locale);
    const i = locale === "zh-CN" ? 0 : 1;
    for (const id of BUILTIN_AGENT_MODE_IDS) {
      expect(popup.getByText(dict[`agentMode.${id}`]), `title ${id}`).toBeTruthy();
      expect(popup.getByText(dict[`agentMode.${id}.desc`]), `desc ${id}`).toBeTruthy();
      expect(popup.queryByText(`raw-title-${id}`)).toBeNull();
      expect(popup.queryByText(`raw-desc-${id}`)).toBeNull();
    }
    expect(popup.getByText(SKILLS_CREATOR[i])).toBeTruthy();
    expect(popup.getByText(SKILLS_CREATOR_DESC[i])).toBeTruthy();
    expect(popup.queryByText("skills-creator")).toBeNull();
  });

  it.each(LOCALES)("$locale plan 档在两个选择器的渲染标签互不相同", ({ locale }) => {
    const i = locale === "zh-CN" ? 0 : 1;
    const permissionPopup = openPermissionPicker(locale);
    const permissionPlan = permissionPopup.getByText(PERMISSION_LABELS.plan[i]).textContent;
    cleanup();
    const agentPopup = openAgentPicker(locale);
    const agentPlan = agentPopup.getByText(AGENT_PLAN[i]).textContent;
    expect(permissionPlan).toBe(PERMISSION_LABELS.plan[i]);
    expect(agentPlan).toBe(AGENT_PLAN[i]);
    expect(permissionPlan).not.toBe(agentPlan);
  });

  it.each(LOCALES)("$locale 选中行带勾选且触发器显示选中标题", ({ locale, dict }) => {
    const t = createT(locale);
    const popup = openAgentPicker(locale, "plan");
    expect(screen.getByRole("button", { name: t("agentMode") }).textContent).toContain(dict["agentMode.plan"]);
    const planRow = popup.getByText(dict["agentMode.plan"]).closest("button")!;
    const defaultRow = popup.getByText(dict["agentMode.default"]).closest("button")!;
    expect(planRow.querySelector("svg")).not.toBeNull();
    expect(defaultRow.querySelector("svg")).toBeNull();
  });

  it.each(LOCALES)("$locale 常规设置权限选项共用固定标签", ({ locale }) => {
    const t = createT(locale);
    const i = locale === "zh-CN" ? 0 : 1;
    render(<GeneralPanel t={t} settings={settings} appInfo={null} onPatchSettings={() => {}} />);
    fireEvent.click(screen.getByRole("button", { name: t("settings.general.permission") }));
    for (const id of ["ask", "auto", "plan", "full"] as const) {
      expect(screen.getByRole("button", { name: PERMISSION_LABELS[id][i] })).toBeTruthy();
    }
  });

  it.each(LOCALES)("$locale 首启弹窗权限选项共用固定标签", ({ locale }) => {
    const t = createT(locale);
    const i = locale === "zh-CN" ? 0 : 1;
    render(<OnboardingDialog t={t} settings={settings} onFinish={() => {}} onSkip={() => {}} />);
    fireEvent.click(screen.getByRole("button", { name: t("settings.general.permission") }));
    for (const id of ["ask", "auto", "plan", "full"] as const) {
      expect(screen.getByRole("button", { name: PERMISSION_LABELS[id][i] })).toBeTruthy();
    }
  });
});
import { describe, expect, it } from "vitest";
import { BUILTIN_AGENT_MODE_IDS } from "./builtinAgentModes";
import { enUS, zhCN } from "./i18n";

const PERMISSION_LABELS = [
  ["ask", "变更前确认", "Confirm changes"],
  ["auto", "自动编辑", "Auto edit"],
  ["plan", "计划模式", "Plan mode"],
  ["full", "完全访问", "Full access"],
] as const;

const PERMISSION_DESCRIPTIONS = [
  ["permission.mode.ask.desc", "没有被规则放行的调用都会先问你，包括读取文件。", "Asks before any call no rule allows, even file reads."],
  ["permission.mode.auto.desc", "未命中规则的调用自动放行，含命令执行；拒绝规则仍生效。", "No prompts, even for commands. Deny rules apply."],
  ["permission.mode.plan.desc", "批准前只读：先出计划，经你批准后才开始改动。", "Read-only until you approve a plan."],
  ["permission.mode.full.desc", "不再询问，并且不执行任何拒绝规则。请谨慎使用。", "No confirmations; deny rules not applied. Use with care."],
] as const;

const FINAL_AGENT_MODE_COPY = [
  ["agentMode.plan", "规划助手", "Planner"],
  ["agentMode.plan.desc", "先调研再给方案；是否允许改动由权限模式决定。", "Research first, then propose. Edits follow permission mode."],
  ["agentMode.coordinator", "协同模式", "Coordinator"],
  ["agentMode.coordinator.desc", "编排队友与子代理。", "Orchestrates teammates and one-shot subagents."],
] as const;

const SKILLS_CREATOR_COPY = [
  ["agentMode.skills-creator", "技能创建", "Skill Creation"],
  ["agentMode.skills-creator.desc", "编写和验证可复用的技能。", "Create and validate reusable skills."],
  ["settings.plugins.builtin.skills-creator", "技能创建", "Skill Creation"],
  ["settings.plugins.builtin.skills-creator.desc", "编写和验证可复用的技能。", "Create and validate reusable skills."],
] as const;

const BUILTIN_MODE_COPY = {
  default: {
    zh: ["默认模式", "通用助手，无额外人设。"],
    en: ["Default mode", "General assistant with no extra persona."],
  },
  creation: {
    zh: ["创建模式", "引导创建插件与模式。"],
    en: ["Creation", "Guided creation of plugins and modes."],
  },
  "skills-creator": {
    zh: ["技能创建", "编写和验证可复用的技能。"],
    en: ["Skill Creation", "Create and validate reusable skills."],
  },
  plan: {
    zh: ["规划助手", "先调研再给方案；是否允许改动由权限模式决定。"],
    en: ["Planner", "Research first, then propose. Edits follow permission mode."],
  },
  focus: {
    zh: ["专注模式", "单任务深入执行。"],
    en: ["Focus", "Single-task deep-dive persona."],
  },
  minimal: {
    zh: ["极简模式", "精简执行，少说多做。"],
    en: ["Minimal", "Terse execution persona."],
  },
  learning: {
    zh: ["学习模式", "边做边讲解。"],
    en: ["Learning", "Explain-while-doing persona."],
  },
  auto: {
    zh: ["自主模式", "自主推进任务清单。"],
    en: ["Auto", "Autonomous task-list execution persona."],
  },
  coordinator: {
    zh: ["协同模式", "编排队友与子代理。"],
    en: ["Coordinator", "Orchestrates teammates and one-shot subagents."],
  },
} as const;

describe("mode labels", () => {
  it.each(["plan", "auto"] as const)("distinguishes the %s permission and agent-mode labels in Chinese", (id) => {
    expect(zhCN[`permission.mode.${id}`]).not.toBe(zhCN[`agentMode.${id}`]);
  });

  it.each(["plan", "auto"] as const)("distinguishes the %s permission and agent-mode labels in English", (id) => {
    expect(enUS[`permission.mode.${id}`]).not.toBe(enUS[`agentMode.${id}`]);
  });

  it.each(PERMISSION_LABELS)("keeps the %s permission display label fixed", (id, zh, en) => {
    expect(zhCN[`permission.mode.${id}`]).toBe(zh);
    expect(enUS[`permission.mode.${id}`]).toBe(en);
  });

  it.each(PERMISSION_DESCRIPTIONS)("pins the final permission description for %s", (key, zh, en) => {
    expect(zhCN[key]).toBe(zh);
    expect(enUS[key]).toBe(en);
  });

  it.each(FINAL_AGENT_MODE_COPY)("pins the final agent-mode copy for %s", (key, zh, en) => {
    expect(zhCN[key]).toBe(zh);
    expect(enUS[key]).toBe(en);
  });

  it.each(SKILLS_CREATOR_COPY)("pins the skill-creation copy for %s", (key, zh, en) => {
    expect(zhCN[key]).toBe(zh);
    expect(enUS[key]).toBe(en);
  });

  it.each(BUILTIN_AGENT_MODE_IDS)("keeps the %s picker and plugin-page titles aligned", (id) => {
    const pickerKey = `agentMode.${id}`;
    const pluginKey = `settings.plugins.builtin.${id}`;
    expect(zhCN[pluginKey], `zh ${id}: ${pluginKey}`).toBe(zhCN[pickerKey]);
    expect(enUS[pluginKey], `en ${id}: ${pluginKey}`).toBe(enUS[pickerKey]);
  });

  it.each(BUILTIN_AGENT_MODE_IDS)("keeps the %s picker and plugin-page descriptions aligned", (id) => {
    const pickerKey = `agentMode.${id}.desc`;
    const pluginKey = `settings.plugins.builtin.${id}.desc`;
    expect(zhCN[pluginKey], `zh ${id}: ${pluginKey}`).toBe(zhCN[pickerKey]);
    expect(enUS[pluginKey], `en ${id}: ${pluginKey}`).toBe(enUS[pickerKey]);
  });

  it.each(BUILTIN_AGENT_MODE_IDS)("pins the plugin-page copy for %s", (id) => {
    const copy = BUILTIN_MODE_COPY[id];
    expect(zhCN[`settings.plugins.builtin.${id}`]).toBe(copy.zh[0]);
    expect(zhCN[`settings.plugins.builtin.${id}.desc`]).toBe(copy.zh[1]);
    expect(enUS[`settings.plugins.builtin.${id}`]).toBe(copy.en[0]);
    expect(enUS[`settings.plugins.builtin.${id}.desc`]).toBe(copy.en[1]);
  });

  it("does not promise approval for every plan", () => {
    expect(zhCN["permission.mode.plan.desc"]).not.toMatch(/每份计划|每一份计划|都会请你批准/);
    expect(enUS["permission.mode.plan.desc"]).not.toMatch(/\b(?:every|each)\s+plan\b/i);
  });

  const LENGTH_GUARDS = [
    ...PERMISSION_DESCRIPTIONS.map(([key]) => key),
    ...BUILTIN_AGENT_MODE_IDS.map((id) => `agentMode.${id}.desc`),
  ];
  it.each(LENGTH_GUARDS)("keeps %s within the two-line dictionary budget", (key) => {
    expect((zhCN[key] ?? "").length, `zh ${key}`).toBeLessThanOrEqual(28);
    expect((enUS[key] ?? "").length, `en ${key}`).toBeLessThanOrEqual(64);
  });
});

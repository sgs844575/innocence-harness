/**
 * 内置智能体模式 id，顺序对应 scripts/build-plugins.mjs 中 kind: "agent-mode" 的条目。
 * 清单漂移由 src/main/pluginBoot/sessionComposition.test.ts 的 staging 守护抓住。
 */
export const BUILTIN_AGENT_MODE_IDS = [
  "default",
  "creation",
  "skills-creator",
  "plan",
  "focus",
  "minimal",
  "learning",
  "auto",
  "coordinator",
] as const;

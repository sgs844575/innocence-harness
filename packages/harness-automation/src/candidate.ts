import { AutomationCandidateSchema, type AutomationCandidate } from "@innocenceharness/harness-ai-runtime";

// 旧定时与空闲任务只有表达式。除了对应的间隔字段，其余校验全部沿用当前规则。
const [schedule, idle] = AutomationCandidateSchema.shape.trigger.options;
const legacySchema = AutomationCandidateSchema.extend({
  trigger: schedule.omit({ everyMs: true }).or(idle.omit({ idleForMs: true })),
});
const storedSchema = AutomationCandidateSchema.or(legacySchema);

export type StoredAutomationCandidate = AutomationCandidate | ReturnType<typeof legacySchema.parse>;
export type TimedAutomationCandidate = AutomationCandidate & {
  trigger: Exclude<AutomationCandidate["trigger"], { kind: "manual" }>;
};

/** 仅用于已通过校验的候选，旧表达式没有可调度的间隔。 */
export function isTimed(candidate: StoredAutomationCandidate): candidate is TimedAutomationCandidate {
  return Object.hasOwn(candidate.trigger, "everyMs") || Object.hasOwn(candidate.trigger, "idleForMs");
}

function validFields(raw: unknown, candidate: StoredAutomationCandidate): boolean {
  // 解析会移除未声明的键。显式给出的错误间隔不能因此变成旧表达式或手动任务。
  const { trigger } = raw as { trigger: object };
  return ["everyMs", "idleForMs"].every((key) => Object.hasOwn(trigger, key) === Object.hasOwn(candidate.trigger, key))
    && candidate.trigger.expression.trim().length > 0
    && candidate.reviewSummary.trim().length > 0
    && candidate.actions.every((action) => action.command.trim().length > 0)
    && candidate.constraints.every((constraint) => constraint.trim().length > 0);
}

export function parseStoredCandidate(raw: unknown): StoredAutomationCandidate | undefined {
  const parsed = storedSchema.safeParse(raw);
  return parsed.success && validFields(raw, parsed.data) ? parsed.data : undefined;
}

export function requireCurrentCandidate(raw: unknown): AutomationCandidate {
  const parsed = AutomationCandidateSchema.safeParse(raw);
  if (!parsed.success || !validFields(raw, parsed.data)) throw new Error("invalid automation candidate");
  return parsed.data;
}

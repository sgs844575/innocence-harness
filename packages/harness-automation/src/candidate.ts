import { isDeepStrictEqual } from "node:util";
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

/** 旧表达式和旧步频只能按原触发器保留，编辑其他字段时不隐式转换。 */
export function candidateForSave(
  raw: unknown, previous: StoredAutomationCandidate | undefined, wholeMinutes: boolean,
): StoredAutomationCandidate {
  const candidate = parseStoredCandidate(raw);
  if (!candidate) throw new Error("invalid automation candidate");
  const known = previous && parseStoredCandidate(previous);
  const unchanged = known && isDeepStrictEqual(known.trigger, candidate.trigger);
  if (!unchanged && candidate.trigger.kind !== "manual") {
    if (!isTimed(candidate)) throw new Error("invalid automation candidate");
    const { trigger } = candidate;
    const minutes = (trigger.kind === "schedule" ? trigger.everyMs : trigger.idleForMs) / 60_000;
    if (wholeMinutes && (!Number.isInteger(minutes) || minutes < 1 || minutes > 43_200)) {
      throw new Error("invalid automation candidate");
    }
  }
  if (previous && unchanged && isDeepStrictEqual(candidate, known)) return previous;
  const next: StoredAutomationCandidate = { ...previous, ...candidate };
  if (previous && unchanged) next.trigger = previous.trigger;
  // 表单只接收已知字段，保留原值未改的动作所携带的旧扩展，包括重新排列的动作。
  if (previous && known) {
    const remaining = new Map<string, typeof previous.actions>();
    for (const [i, action] of known.actions.entries()) {
      const key = JSON.stringify([action.kind, action.command]);
      const same = remaining.get(key) ?? [];
      same.push(previous.actions[i]!);
      remaining.set(key, same);
    }
    next.actions = candidate.actions.map((action) =>
      remaining.get(JSON.stringify([action.kind, action.command]))?.shift() ?? action);
  }
  return next;
}

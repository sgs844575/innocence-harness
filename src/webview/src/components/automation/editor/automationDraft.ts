import type {
  AutomationCandidate, AutomationDefinition, AutomationSaveRequest, AutomationTargetChoice, StoredAutomationCandidate,
} from "../../../../../shared/automationIpc";
import { activeAutomationRunId } from "../../../../../shared/automationIpc";
import type { HarnessSettings } from "../../../../../shared/ipc";
import type { AutomationTarget } from "../../../state/automationTargets";
import type { AutomationEditorProps } from "../contracts";

type Trigger = StoredAutomationCandidate["trigger"];
type Sessions = AutomationEditorProps["sessions"];
export type Unit = "minute" | "hour" | "day";
export type Action = AutomationCandidate["actions"][number];
export type Errors = Record<string, string>;
export const units: Unit[] = ["minute", "hour", "day"];
const scale = { minute: 1, hour: 60, day: 1440 };

export interface Draft {
  name: string;
  enabled: boolean;
  reference?: Trigger;
  keep: boolean;
  trigger: Trigger["kind"];
  interval: string;
  unit: Unit;
  target: AutomationTargetChoice["kind"];
  chat: string;
  selected?: AutomationTarget | null;
  limit: string;
  unlimited: boolean;
  actions: Action[];
  constraints: string[];
  summary: string;
}

export function duration(trigger: Trigger): number | undefined {
  return "everyMs" in trigger ? trigger.everyMs : "idleForMs" in trigger ? trigger.idleForMs : undefined;
}

export function legacy(trigger?: Trigger): "expression" | "exact" | undefined {
  if (!trigger || trigger.kind === "manual") return;
  const ms = duration(trigger);
  if (ms === undefined) return "expression";
  if (ms < 60_000 || ms > 43_200 * 60_000 || ms % 60_000) return "exact";
}

export function splitTime(ms: number): { interval: string; unit: Unit } {
  const minutes = ms / 60_000;
  const unit = minutes % 1440 === 0 ? "day" : minutes % 60 === 0 ? "hour" : "minute";
  return { interval: String(minutes / scale[unit]), unit };
}

export function createDraft(item?: AutomationDefinition, sessions?: Sessions): Draft {
  const candidate = item?.candidate;
  const trigger = candidate?.trigger;
  const chat = item?.targetSessionId ?? "";
  const keep = !!legacy(trigger);
  return {
    name: item?.name ?? "", enabled: item?.enabled ?? false,
    reference: trigger, keep, trigger: trigger?.kind ?? "manual",
    ...splitTime(trigger && !keep ? duration(trigger) ?? 3_600_000 : 3_600_000),
    target: chat ? "session" : "choose", chat,
    selected: chat && sessions?.phase === "ready" ? sessions.targets.find(t => t.value === chat) ?? null : undefined,
    limit: String(item?.maxRuns ?? 1), unlimited: !!item && item.maxRuns === undefined,
    actions: candidate?.actions ?? [{ kind: "run-command", command: "" }],
    constraints: candidate?.constraints ?? [], summary: candidate?.reviewSummary ?? "",
  };
}

export function applyCandidate(draft: Draft, candidate: AutomationCandidate): Draft {
  return {
    ...draft, reference: candidate.trigger, keep: false, trigger: candidate.trigger.kind,
    ...splitTime(duration(candidate.trigger) ?? 3_600_000),
    actions: candidate.actions, constraints: candidate.constraints, summary: candidate.reviewSummary,
  };
}

/** 回执缺项时不替换编辑稿。非整分钟的候选允许核对和修改，提交仍须通过表单校验。 */
export function hasCandidate(candidate: AutomationCandidate): boolean {
  const text = (value: unknown) => typeof value === "string" && !!value.trim();
  const trigger = candidate?.trigger;
  if (!text(trigger?.expression) || !text(candidate?.reviewSummary)) return false;
  const ms = duration(trigger);
  if (trigger.kind !== "manual" && (ms === undefined || !Number.isSafeInteger(ms) || ms <= 0)) return false;
  return ["schedule", "idle", "manual"].includes(trigger.kind) &&
    Array.isArray(candidate.actions) && candidate.actions.length > 0 &&
    candidate.actions.every(action => ["run-command", "notify", "review"].includes(action?.kind) && text(action.command)) &&
    Array.isArray(candidate.constraints) && candidate.constraints.every(text);
}

export function manual(draft: Draft, item?: AutomationDefinition): boolean {
  return draft.keep ? legacy(item?.candidate.trigger) === "expression" : draft.trigger === "manual";
}

function triggerFor(draft: Draft, item?: AutomationDefinition): Trigger | undefined {
  if (draft.keep && item) return item.candidate.trigger;
  const { trigger, reference, interval, unit } = draft;
  if (trigger === "manual") return reference?.kind === "manual" ? reference : { kind: trigger, expression: "Manual" };
  const minutes = Number(interval) * scale[unit];
  if (!/^\d+$/.test(interval) || !Number.isSafeInteger(minutes) || minutes < 1 || minutes > 43_200) return;
  const ms = minutes * 60_000;
  if (reference?.kind === trigger && duration(reference) === ms) return reference;
  const time = String(minutes) + (minutes === 1 ? " minute" : " minutes");
  return trigger === "schedule"
    ? { kind: "schedule", everyMs: ms, expression: "Every " + time }
    : { kind: "idle", idleForMs: ms, expression: "Idle for " + time };
}

export function chatIssue(d: Draft, item: AutomationDefinition | undefined, sessions: Sessions): string | undefined {
  if (d.target !== "session") return;
  if (sessions.phase !== "ready") return sessions.phase === "failed" ? "sessionsFailed" : "checking";
  if (!d.chat) return "needTarget";
  const current = sessions.targets.find(t => t.value === d.chat);
  if (!current || (item?.targetUnavailable && item.targetSessionId === d.chat)) return "missingChat";
  if (d.selected === null || (d.selected && (d.selected.createdAt !== current.createdAt || d.selected.path !== current.path
    || d.selected.generation !== current.generation))) return "changedTarget";
}

function destination(d: Draft, item?: AutomationDefinition): AutomationTargetChoice {
  if (d.target === "session") {
    const own = item?.independent && item.targetSessionId === d.chat;
    return { kind: own ? "independent" : "session", sessionId: d.chat };
  }
  return { kind: d.target };
}

/** 原始内容不翻译。请求只投影允许编辑的字段，计数、清单、路径和运行身份均留在宿主。 */
export function prepareSave(d: Draft, item: AutomationDefinition | undefined, sessions: Sessions): {
  request?: AutomationSaveRequest; errors: Errors;
} {
  const errors: Errors = {};
  if (!d.name.trim()) errors.name = "needName";
  const trigger = triggerFor(d, item);
  if (!trigger) errors.interval = "range";
  if (d.target === "choose" && !manual(d, item)) errors.target = "requiredTarget";
  const chat = chatIssue(d, item, sessions);
  if (chat) errors.chat = chat;
  const maxRuns = d.unlimited ? null : Number(d.limit);
  if (maxRuns !== null && (!/^\d+$/.test(d.limit) || maxRuns < 1 || maxRuns > 999_999)) errors.limit = "needLimit";
  if (!d.actions.length) errors["action-0"] = "needAction";
  d.actions.forEach((a, i) => { if (!a.command.trim()) errors["action-" + i] = "needAction"; });
  d.constraints.forEach((r, i) => { if (!r.trim()) errors["rule-" + i] = "needRule"; });
  if (!d.summary.trim()) errors.summary = "needSummary";
  if (!trigger || Object.keys(errors).length) return { errors };
  return {
    errors,
    request: {
      ...(item && { id: item.id, expectedUpdatedAt: item.updatedAt, expectedActiveRunId: activeAutomationRunId(item) }),
      name: d.name.trim(), enabled: d.enabled, maxRuns, target: destination(d, item),
      candidate: {
        trigger, actions: d.actions.map(({ kind, command }) => ({ kind, command })),
        constraints: [...d.constraints], reviewSummary: d.summary,
      },
    },
  };
}

export function needsConfirmation(item: AutomationDefinition | undefined, request: AutomationSaveRequest): boolean {
  const status = item?.latestRun?.status;
  if (!item || (status !== "reserved" && status !== "running")) return false;
  const target = request.target;
  const targetChanged = target.kind === "choose" ? !!item.targetSessionId :
    !target.sessionId || item.targetSessionId !== target.sessionId;
  return targetChanged || item.enabled !== request.enabled || item.name !== request.name
    || JSON.stringify(item.candidate) !== JSON.stringify(request.candidate)
    || (status === "reserved" && (item.maxRuns ?? null) !== request.maxRuns);
}

export function supportsGeneration(settings: HarnessSettings): boolean {
  const profile = settings.profiles.find(p => p.id === settings.activeProfileId && p.enabled);
  const model = profile?.models.find(m => m.id === settings.activeModel);
  return !!model && !!profile?.apiKey?.trim() && model.structuredOutput !== false
    && model.inputModalities?.includes("text") !== false && model.outputModalities?.includes("text") !== false
    && !model.capabilities?.some(c => c === "embedding" || c === "rerank");
}

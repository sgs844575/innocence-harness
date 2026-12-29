import { activeAutomationRunId, canRunOnce, type AutomationDefinition } from "../../../../shared/automationIpc";
import type { AutomationControls, AutomationRunState } from "../../state/useAutomationRun";
import type { AutomationTranslate } from "./contracts";
import { duration, legacy } from "./editor/automationDraft";
import { labels, triggerLabel } from "./editor/editorText";

type Sessions = AutomationControls["sessions"];
export type Filter = "all" | "enabled" | "disabled";

export function sameVersion(item: AutomationDefinition, current?: AutomationDefinition): boolean {
  return !!current && current.id === item.id && current.createdAt === item.createdAt && current.updatedAt === item.updatedAt;
}

/** 同一任务的次数与预留时间单调递增。定义写回不会增加版本下的运行阶段。 */
export function compareProgress(next: AutomationDefinition, live: AutomationDefinition) {
  const count = (next.runCount ?? 0) - (live.runCount ?? 0);
  if (count) return count;
  const a = next.latestRun;
  const b = live.latestRun;
  if (!a || !b) return Number(!!a) - Number(!!b);
  if (a.id !== b.id) return a.reservedAt - b.reservedAt;
  const stage = (status: string) => status === "reserved" ? 0 : status === "running" ? 1 : 2;
  return stage(a.status) - stage(b.status);
}

/** 每次读取都是整份快照。查询开始后的写回优先，旧运行进度和已经删除的身份不能回流。 */
export function listAfterRead(
  incoming: AutomationDefinition[], before: AutomationDefinition[], current: AutomationDefinition[],
  changed: ReadonlySet<string>, deleted: ReadonlyMap<string, number>,
): AutomationDefinition[] {
  const original = new Map(before.map((row) => [row.id, row]));
  const latest = new Map(current.map((row) => [row.id, row]));
  const result: AutomationDefinition[] = [];
  for (const item of incoming) {
    const live = latest.get(item.id);
    if (!live && (original.has(item.id) || deleted.get(item.id) === item.createdAt)) continue;
    latest.delete(item.id);
    if (!live || item.createdAt !== live.createdAt) {
      result.push(item);
      continue;
    }
    const progress = compareProgress(item, live);
    const stale = item.updatedAt < live.updatedAt || progress < 0;
    const untouched = !changed.has(item.id) && live.targetUnavailable === item.targetUnavailable &&
      live.latestRun?.status === item.latestRun?.status;
    const sameRun = !progress && live.latestRun?.id === item.latestRun?.id;
    if (stale || (item.updatedAt === live.updatedAt && sameRun && (original.get(item.id) !== live || untouched))) {
      result.push(live);
    } else result.push({ ...item });
  }
  for (const [id, live] of latest) {
    if (original.get(id) !== live) result.push(live);
  }
  return result;
}

export function triggerInfo(item: AutomationDefinition, t: AutomationTranslate) {
  const trigger = item.candidate.trigger;
  const old = legacy(trigger);
  const label = labels(t);
  if (old === "expression") return { kind: "manual" as const, legacy: true, text: label("manualOnly") };
  if (old === "exact") {
    const n = duration(trigger)!.toLocaleString(t("automation.list.locale"));
    return { kind: trigger.kind, legacy: true, text: label("milliseconds", { n }) };
  }
  return { kind: trigger.kind, legacy: false, text: triggerLabel(trigger, label) };
}

export function runCount(item: AutomationDefinition, t: AutomationTranslate) {
  const key = item.maxRuns !== undefined ? "limited" : item.runCount === 1 ? "countOne" : "count";
  return t("automation.list." + key)
    .replace("{used}", String(item.runCount ?? 0)).replace("{max}", String(item.maxRuns));
}

export function activeRun(item: AutomationDefinition, run?: AutomationRunState) {
  return activeAutomationRunId(item) !== null || (run?.createdAt === item.createdAt && run.status === "pending");
}

export function capped(item: AutomationDefinition) {
  return item.maxRuns !== undefined && (item.runCount ?? 0) >= item.maxRuns;
}

export function missingTarget(item: AutomationDefinition, sessions: Sessions) {
  if (item.targetUnavailable) return true;
  if (item.targetSessionId === undefined) return !canRunOnce(item.candidate);
  return sessions.phase === "ready" && !sessions.targets.some(({ value }) => value === item.targetSessionId);
}

export function trialIssue(item: AutomationDefinition, sessions: Sessions, run?: AutomationRunState) {
  if (activeRun(item, run)) return "automation.list.trialOccupied";
  if (capped(item)) return "automation.list.limitAdvice";
  if (!item.enabled) return "automation.list.disabledTitle";
  if (missingTarget(item, sessions)) return "automation.list.targetReason";
  if (sessions.phase === "loading") return "automation.loadingTargets";
  if (sessions.phase === "failed") return "automation.targetsFailed";
  if (!sessions.targets.length) return "automation.noTargets";
}

export function matches(
  item: AutomationDefinition, sessions: Sessions, filter: Filter, query: string, t: AutomationTranslate,
): boolean {
  if (filter !== "all" && item.enabled !== (filter === "enabled")) return false;
  if (!query.trim()) return true;
  const target = sessions.targets.find(({ value }) => value === item.targetSessionId);
  const label = missingTarget(item, sessions) ? t("automation.list.unavailable") :
    !item.targetSessionId ? t("automation.list.perRun") : target && target.project + " · " + target.chatName;
  return [item.name, item.candidate.reviewSummary, target?.title, target?.label, label]
    .some((field) => field?.toLowerCase().includes(query.trim().toLowerCase()));
}

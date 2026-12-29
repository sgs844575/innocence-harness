import type { AutomationRunLocation, AutomationRunView } from "../../../../../shared/automationIpc";
import type { AutomationJump } from "../contracts";

const statuses = new Set(["reserved", "running", "completed", "cancelled", "failed", "unknown", "interrupted"]);
const sources = new Set(["manual", "schedule", "idle"]);
const identifier = (value: string) => typeof value === "string" && !!value && value.trim() === value;
const timestamp = (value: number) => Number.isSafeInteger(value) && value >= 0;

/** 宿主提供最新在先的顺序。时间相同也不重排，累计次数与保留条数互相独立。 */
export function recentRuns(input: AutomationRunView[]): AutomationRunView[] {
  if (!Array.isArray(input)) throw new Error("Invalid run history");
  const rows = input.slice(0, 100);
  const seen = new Set<string>();
  for (const row of rows) {
    if (!row || !identifier(row.id) || seen.has(row.id) || !identifier(row.sessionId) ||
        !statuses.has(row.status) || !sources.has(row.trigger) || !timestamp(row.reservedAt) ||
        (row.startedAt !== undefined && !timestamp(row.startedAt)) ||
        (row.endedAt !== undefined && !timestamp(row.endedAt))) throw new Error("Invalid run history");
    seen.add(row.id);
  }
  return rows;
}

export function canLocate(run: AutomationRunView) {
  return run.startedAt !== undefined && run.status !== "reserved" && run.status !== "running" && run.status !== "interrupted";
}

const unverified = { kind: "unavailable", reason: "unverified" } as const;
const lost = { kind: "unavailable", reason: "target" } as const;

export function checkedLocation(run: AutomationRunView, result: AutomationRunLocation): AutomationRunLocation {
  if (!canLocate(run) || !result) return unverified;
  if (result.kind === "unavailable") {
    return ["active", "notStarted", "missing", "target", "unverified"].includes(result.reason) ? result : unverified;
  }
  if (result.sessionId !== run.sessionId) return lost;
  if (result.kind === "task") return identifier(result.taskId) && identifier(result.routeId) ? result : unverified;
  if (result.kind !== "turn" || !identifier(result.messageId) || !Number.isSafeInteger(result.turn) || result.turn < 1 ||
      typeof result.partial !== "boolean" || !Number.isSafeInteger(result.fileCount)) return unverified;
  if (result.changes === "files") return result.fileCount > 0 ? result : unverified;
  if (result.fileCount !== 0) return unverified;
  if (result.changes === "empty" && !result.partial) return result;
  return result.changes === "unverified" ? result : unverified;
}

/** 原消息重新装载可换显示编号。会话与任务路由在核对期间不能被另一目标代替。 */
export function sameDestination(previous: AutomationRunLocation, current: AutomationRunLocation) {
  if (previous.kind === "turn" && current.kind === "turn") return previous.sessionId === current.sessionId;
  return previous.kind === "task" && current.kind === "task" && previous.sessionId === current.sessionId &&
    previous.taskId === current.taskId && previous.routeId === current.routeId;
}

export function jumpFor(
  id: string, run: AutomationRunView, previous: AutomationRunLocation,
  result: AutomationRunLocation, mode: AutomationJump["mode"],
): AutomationJump | undefined {
  const location = checkedLocation(run, result);
  if (location.kind === "unavailable" || !sameDestination(previous, location)) return;
  if (location.kind === "task" && mode !== "review") return;
  if (mode === "review" && location.kind === "turn" &&
      (location.changes !== "files" || previous.kind !== "turn" || previous.changes !== "files")) return;
  return { id, runId: run.id, location, mode };
}

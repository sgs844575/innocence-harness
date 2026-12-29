import type { AutomationDefinition, AutomationRun, AutomationTarget } from "./types";

export const MAX_HISTORY = 100;
const session = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/;
const segment = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/;
const message = /^automation_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const targetKeys = ["sessionId", "sessionCreatedAt", "routeId", "taskId", "workspaceId"];
const runKeys = ["id", "definitionUpdatedAt", "trigger", "target", "reservedAt", "status"];

function check(condition: unknown): asserts condition {
  if (!condition) throw new Error("invalid automation progress");
}

export function validTime(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

export function timestamp(now: () => number, minimum = 0): number {
  const time = now();
  check(validTime(time) && validTime(minimum));
  return Math.max(time, minimum);
}

export function validSession(value: unknown): value is string {
  return typeof value === "string" && session.test(value);
}

function fields(value: object, required: string[], optional: string[] = []) {
  check(value && typeof value === "object" && !Array.isArray(value));
  check(required.every((key) => Object.hasOwn(value, key)));
  check(Object.keys(value).every((key) => required.includes(key) || optional.includes(key)));
}

export function assertTarget(target: AutomationTarget): void {
  fields(target, targetKeys);
  check(validSession(target.sessionId));
  check(validTime(target.sessionCreatedAt));
  check(typeof target.routeId === "string" && segment.test(target.routeId));
  check(target.taskId === "" ? target.routeId === "main" : typeof target.taskId === "string" && segment.test(target.taskId));
  check(typeof target.workspaceId === "string" && /^[0-9a-f]{64}$/.test(target.workspaceId));
}

function assertRun(run: AutomationRun, definition: AutomationDefinition) {
  fields(run, runKeys, ["startedAt", "endedAt"]);
  check(typeof run.id === "string" && message.test(run.id));
  check(run.trigger === "manual" || run.trigger === "schedule" || run.trigger === "idle");
  assertTarget(run.target);
  check(validTime(run.definitionUpdatedAt) && run.definitionUpdatedAt <= definition.updatedAt &&
    run.definitionUpdatedAt >= definition.createdAt);
  check(validTime(run.reservedAt));
  const { startedAt, endedAt } = run;
  if (startedAt !== undefined) check(validTime(startedAt) && startedAt >= run.reservedAt);
  if (endedAt !== undefined) check(validTime(endedAt) && endedAt >= (startedAt ?? run.reservedAt));
  switch (run.status) {
    case "reserved": return check(startedAt === undefined && endedAt === undefined);
    case "running": return check(startedAt !== undefined && endedAt === undefined);
    case "interrupted": return check(startedAt === undefined && endedAt !== undefined);
    case "completed":
    case "unknown": return check(startedAt !== undefined && endedAt !== undefined);
    // 已排队但尚未启动时也可能校验失败或被取消。
    case "failed":
    case "cancelled": return check(endedAt !== undefined);
    default: throw new Error("invalid automation status");
  }
}

/** 只校验进度及其引用。定义本身允许保留旧扩展，目标和历史禁止额外正文。 */
export function assertAutomationProgress(definition: AutomationDefinition): void {
  check(definition && validTime(definition.createdAt) && validTime(definition.updatedAt) &&
    definition.updatedAt >= definition.createdAt);
  const { target, independent, maxRuns, runCount = 0, history = [] } = definition;
  if (target !== undefined) {
    assertTarget(target);
    check(target.sessionId === definition.targetSessionId);
  }
  if (independent !== undefined) check(typeof independent === "boolean" && (!independent || target?.taskId === ""));
  if (maxRuns !== undefined) check(validTime(maxRuns) && maxRuns > 0 && maxRuns <= 999_999);
  check(validTime(runCount) && Array.isArray(history) && history.length <= MAX_HISTORY);
  const ids = new Set<string>();
  let counted = 0;
  let previous = 0;
  for (const run of history) {
    assertRun(run, definition);
    check(!ids.has(run.id) && run.reservedAt >= previous);
    ids.add(run.id);
    previous = run.reservedAt;
    if (run.startedAt !== undefined) counted++;
  }
  // 历史可被裁剪，上限可调低，都不能倒推或重置已执行次数。
  check(runCount >= counted);
}

export function automationLimitReached(definition: AutomationDefinition): boolean {
  return (definition.runCount ?? 0) >= (definition.maxRuns ?? Number.MAX_SAFE_INTEGER);
}

import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { definitionFor, resolveTarget, sameExecution } from "./definition";
import { assertAutomationProgress, automationLimitReached, MAX_HISTORY, timestamp } from "./progress";
import type { AutomationDefinition, AutomationExecution, AutomationRun, AutomationServiceOptions, DispatchOutcome } from "./types";

function checkAvailable(definition: AutomationDefinition) {
  if (definition.enabled !== true) throw new Error("automation is disabled");
  if (automationLimitReached(definition)) throw new Error("automation run limit reached");
}

function save(options: AutomationServiceOptions, definition: AutomationDefinition) {
  assertAutomationProgress(definition);
  options.store.save(definition);
  try { options.changed?.(definition.id); } catch { /* 通知失败不撤回已经落盘的状态。 */ }
}

function result(status: AutomationRun["status"], productive?: boolean): DispatchOutcome {
  if (status === "completed") return { status, ...(typeof productive === "boolean" && { productive }) };
  return { status: status === "cancelled" ? status : "failed", productive: false };
}

/** 一个预留只允许在真实出队时领取一次。派发端只能引用它，不能传入计数或目标变更。 */
export function reserveRun(
  options: AutomationServiceOptions, definition: AutomationDefinition, sessionId: string,
  trigger: AutomationRun["trigger"], signal: AbortSignal,
) {
  const { id, updatedAt, createdAt } = definition;
  const now = options.now ?? Date.now;
  checkAvailable(definition);
  const target = resolveTarget(options, sessionId, definition.target);
  options.checkRun?.(id, createdAt, sessionId, trigger);
  const current = definitionFor(options, id, updatedAt);
  if (current.createdAt !== createdAt || !sameExecution(definition, current)) throw new Error("stale automation definition");
  checkAvailable(current);
  const history = current.history ?? [];
  if (history.some((item) => item.endedAt === undefined)) throw new Error("automation already running");
  const last = history.at(-1);
  let entry: AutomationRun = {
    id: "automation_" + randomUUID(), definitionUpdatedAt: updatedAt, target, trigger, status: "reserved",
    reservedAt: timestamp(now, Math.max(updatedAt, last?.endedAt ?? 0)),
  };
  let attempted = false;
  let closed = false;
  let notification: (() => void) | undefined;
  if (signal.aborted) return;
  save(options, {
    ...current,
    ...(current.targetSessionId && { target }),
    runCount: current.runCount ?? 0,
    history: [...history.slice(1 - MAX_HISTORY), entry],
  });

  function replace(latest: AutomationDefinition, next: AutomationRun) {
    const rows = latest.history;
    const index = rows?.findIndex((row) => row.id === entry.id) ?? -1;
    if (latest.createdAt !== createdAt || !rows || index < 0 || !isDeepStrictEqual(rows[index], entry)) {
      throw new Error("stale automation run");
    }
    const history = rows.slice();
    history[index] = next;
    save(options, { ...latest, history });
    entry = next;
  }

  function start() {
    if (attempted || closed || signal.aborted) throw new Error("stale automation run");
    attempted = true;
    resolveTarget(options, sessionId, target);
    options.checkRun?.(id, createdAt, sessionId, trigger);
    const latest = definitionFor(options, id, updatedAt);
    if (!sameExecution(latest, definition) || (latest.targetSessionId && !isDeepStrictEqual(latest.target, target))) {
      throw new Error("stale automation definition");
    }
    checkAvailable(latest);
    const startedAt = timestamp(now, entry.reservedAt);
    if (signal.aborted) throw new Error("automation cancelled");
    replace({ ...latest, runCount: (latest.runCount ?? 0) + 1 }, { ...entry, status: "running", startedAt });
    signal.throwIfAborted();
  }

  function afterCommit(send: () => void) {
    if (closed || notification || entry.status !== "running" || typeof send !== "function") {
      throw new Error("invalid automation notification");
    }
    notification = send;
  }

  const execution: AutomationExecution = Object.freeze({ id: entry.id, target: Object.freeze({ ...target }), start, afterCommit });
  return {
    execution,
    finish(outcome: DispatchOutcome | void, aborted: boolean): DispatchOutcome {
      closed = true;
      const send = notification;
      notification = undefined;
      const started = entry.startedAt !== undefined;
      const status = aborted || outcome?.status === "cancelled" ? "cancelled"
        : !started || outcome?.status === "failed" ? "failed"
        : outcome?.status === "completed" ? "completed" : "unknown";
      try {
        // 正常编辑会换版，终态只核对原定义及原预留，并合并到最新内容。删除或替换后不再写回。
        const latest = definitionFor(options, id);
        const endedAt = timestamp(now, entry.startedAt ?? entry.reservedAt);
        replace(latest, { ...entry, status, endedAt });
      } catch {
        return result(aborted ? "cancelled" : "failed");
      }
      if (status === "completed" && send) {
        try { void Promise.resolve(send()).catch(() => {}); } catch { /* 通知异常不能撤销已提交的成功。 */ }
      }
      return result(status, outcome?.productive);
    },
  };
}

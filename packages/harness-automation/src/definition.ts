import { isDeepStrictEqual } from "node:util";
import { assertAutomationProgress, assertTarget, validSession, validTime } from "./progress";
import type { AutomationDefinition, AutomationServiceOptions, AutomationTarget } from "./types";

export function requiredText(raw: unknown, error: string): string {
  if (typeof raw !== "string" || !raw.trim()) throw new Error(error);
  return raw.trim();
}

export function definitionFor(options: AutomationServiceOptions, id: string, expected?: number): AutomationDefinition {
  const current = options.store.list().find((item) => item.id === id);
  if (!current) throw new Error("automation not found");
  if (expected !== undefined && (!validTime(expected) || current.updatedAt !== expected)) {
    throw new Error("stale automation definition");
  }
  assertAutomationProgress(current);
  return current;
}

/** 相同会话仅允许补齐缺失的旧证据。不能把替换后的目录或路由重新签为原绑定。 */
export function resolveTarget(
  options: AutomationServiceOptions, sessionId: string, expected?: AutomationTarget,
): AutomationTarget {
  if (!options.resolveTarget || !validSession(sessionId)) throw new Error("invalid automation target");
  try {
    const target = options.resolveTarget(sessionId);
    assertTarget(target);
    if (target.sessionId === sessionId && (!expected || isDeepStrictEqual(target, expected))) return { ...target };
  } catch { /* 目标诊断可能包含本机目录。 */ }
  throw new Error("automation target unavailable");
}

/** 执行内容与调度额度分离，刚用完额度不能中断已开始的回合。 */
export function sameExecution(a: AutomationDefinition, b: AutomationDefinition): boolean {
  return a.enabled === b.enabled && a.targetSessionId === b.targetSessionId && a.name === b.name
    && (!a.target || !b.target || isDeepStrictEqual(a.target, b.target))
    && isDeepStrictEqual(a.candidate, b.candidate) && isDeepStrictEqual(a.loop, b.loop);
}

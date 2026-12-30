import type { RuntimePermissionEvent } from "@innocenceharness/harness-electron";
import type { AskUserContext } from "@innocenceharness/plugin-ask";
import type { PermissionOrigin, SubagentLifecycleEvent } from "../shared/ipc";
import { validToolId } from "../shared/toolIdentity";
import type { AskUserIdentity } from "./askUserPort";

const token = (value: unknown): value is string =>
  typeof value === "string" && /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(value);

/** 只保留可用来标识真实发起者的字段，不能把权限参数或工具详情带入清单。 */
export function requestOrigin(origin?: PermissionOrigin, route?: AskUserIdentity): PermissionOrigin | undefined {
  if (!origin || !["main", "background", "subagent", "teammate"].includes(origin.kind)) return;
  const { kind, childId } = origin;
  const routeId = origin.routeId || route?.routeId;
  const taskId = origin.taskId || route?.taskId;
  if (route && (routeId !== route.routeId || (taskId || "") !== (route.taskId || ""))) return;
  if ((routeId && !token(routeId)) || (taskId && !token(taskId)) || (childId && !token(childId))) return;
  return {
    kind, ...(routeId && { routeId }), ...(taskId && { taskId }),
    ...(childId && (kind === "subagent" || kind === "teammate") && { childId }),
  };
}

interface Source {
  toolName: string;
  sessionId: string;
  messageId: string;
  origin?: PermissionOrigin;
}

/** 只缓存从放行到执行之间的调用身份。模型给出的调用号可能重复，不参与匹配。 */
export function createQuestionOrigins() {
  const grants = new Map<string, Source>();
  let disposed = false;
  const key = (sessionId: string, invocationId: string) => JSON.stringify([sessionId, invocationId]);

  function finish(sessionId: string, invocationId?: string) {
    if (invocationId) grants.delete(key(sessionId, invocationId));
  }

  return {
    record(sessionId: string, messageId: string, event: RuntimePermissionEvent) {
      if (disposed || (event.toolName !== "ask_user" && !event.toolName?.startsWith("mcp__")) || !validToolId(event.invocationId)) return;
      const id = key(sessionId, event.invocationId);
      if (event.resolution.decision !== "allow" || grants.has(id)) {
        grants.delete(id);
        return;
      }
      grants.set(id, { sessionId, toolName: event.toolName, messageId, origin: requestOrigin(event.origin) });
    },
    // 同一扩展调用可以顺序提问多次，工具结束时才撤销其登记。
    extension(route: AskUserIdentity, scope: NonNullable<AskUserContext["scope"]>) {
      if (!scope || !validToolId(scope.invocationId) || !scope.toolName?.startsWith("mcp__") ||
          scope.sessionId !== route.sessionId || scope.routeId !== route.routeId || scope.taskId !== route.taskId) return;
      const grant = grants.get(key(route.sessionId, scope.invocationId));
      if (!grant || grant.toolName !== scope.toolName) return;
      const origin = requestOrigin(grant.origin, route);
      if (!origin) return;
      return { messageId: grant.messageId, origin, invocationId: scope.invocationId };
    },
    take(route: AskUserIdentity, scope?: AskUserContext["scope"]) {
      if (!scope || scope.sessionId !== route.sessionId || scope.toolName !== "ask_user" ||
          !validToolId(scope.invocationId)) return;
      const id = key(route.sessionId, scope.invocationId);
      const grant = grants.get(id);
      if (!grant || grant.toolName !== "ask_user") return;
      grants.delete(id);
      if ((scope.routeId && scope.routeId !== route.routeId) ||
          (scope.taskId && scope.taskId !== route.taskId)) return;
      return { messageId: grant.messageId, origin: requestOrigin(grant.origin, route) };
    },
    finish,
    done(sessionId: string, messageId: string) {
      for (const [id, entry] of grants) {
        if (entry.sessionId === sessionId && entry.messageId === messageId && entry.origin?.kind !== "subagent")
          grants.delete(id);
      }
    },
    child(event: SubagentLifecycleEvent) {
      if (event.tool?.phase === "result") finish(event.parentSessionId, event.tool.invocationId);
      if (event.status === "started" || event.status === "running") return;
      for (const [id, entry] of grants) {
        if (entry.sessionId === event.parentSessionId && entry.origin?.kind === "subagent" &&
            event.childId === entry.origin.childId) grants.delete(id);
      }
    },
    dispose() { disposed = true; grants.clear(); },
  };
}

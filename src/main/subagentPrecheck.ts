import type { PermissionPrecheck, PermissionSource, SubagentLifecycleEvent } from "../shared/ipc";
import { normalizePermissionPrecheck } from "../shared/permissionRulesIpc";
import { archivedSubagentEvent } from "../shared/subagentIpc";

interface PendingCall {
  name: string;
  precheck?: PermissionPrecheck;
  source?: PermissionSource;
}

/** 子代理可以比父回合活得更久。只跟踪子代理运行期内尚未返回的工具调用。 */
export function createSubagentPrechecks() {
  const runs = new Map<string, Map<string, PendingCall | null>>();
  const key = (session: string, child: string) => JSON.stringify([session, child]);

  function pending(session: string, child: string | undefined, invocation: string | undefined, name: string) {
    if (!child || !invocation) return;
    const call = runs.get(key(session, child))?.get(invocation);
    return call?.name === name ? call : undefined;
  }

  return {
    // 人工应答早于对应的权限决议事件。只保留真实选择，不保存拒绝附注。
    answered(session: string, child: string | undefined, invocation: string | undefined, name: string, source: PermissionSource) {
      const call = pending(session, child, invocation, name);
      if (call) call.source = source;
    },
    decided(session: string, child: string | undefined, invocation: string | undefined, name: string, precheck: PermissionPrecheck) {
      const call = pending(session, child, invocation, name);
      if (call) call.precheck = normalizePermissionPrecheck(precheck);
    },
    live(event: SubagentLifecycleEvent): SubagentLifecycleEvent {
      if (event.status === "running" && !event.tool && !event.resumed) return event;
      const id = key(event.parentSessionId, event.childId);
      if (event.status === "started" || event.resumed) runs.set(id, new Map());
      else if (event.status !== "running") runs.delete(id);
      const clean = archivedSubagentEvent(event);
      const calls = runs.get(id);
      const tool = clean.tool;
      if (!calls || !tool?.invocationId) return clean;
      const invocation = tool.invocationId;
      if (tool.phase === "call") {
        // 同一运行中未返回的执行编号发生冲突时，两条调用都不能采信回执。
        calls.set(invocation, calls.has(invocation) ? null : { name: tool.name });
        return clean;
      }
      const call = calls.get(invocation);
      calls.delete(invocation);
      if (!call?.precheck || call.name !== tool.name) return clean;
      return {
        ...clean,
        tool: {
          ...tool,
          precheck: call.precheck,
          ...(call.precheck.decision === "ask" && call.source ? { permissionSource: call.source } : {}),
        },
      };
    },
  };
}

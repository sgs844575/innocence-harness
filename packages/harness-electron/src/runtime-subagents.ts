import type { SubagentLifecyclePort } from "@innocenceharness/harness-agent";
import type { AgentSession } from "./session";
import type { RuntimeHooks } from "./runtime-types";
import type { RouteBuildContext } from "./runtime-session";
import { routeCacheKey, type RouteSessionCache } from "./route-cache";

/** 活动清单不携带任务指令、推理、工具及结果。 */
export interface LiveSubagent {
  parentSessionId: string;
  childId: string;
  parentInvocationId?: string;
  agentType?: string;
  displayName?: string;
  description: string;
  startedAt: number;
  status: "started" | "running";
  phase?: "queued" | "running";
  canCancel: boolean;
}

function validId(value: unknown): value is string {
  return typeof value === "string" && !!value && value.trim() === value;
}

interface Binding {
  key: string;
  session: AgentSession;
  live: LiveSubagent;
}

/** 每次操作都回到实际运行登记核对。释放中的路由和同号歧义都不授予控制。 */
export class RuntimeSubagents {
  constructor(
    private readonly cache: RouteSessionCache,
    private readonly contexts: ReadonlyMap<string, RouteBuildContext>,
    private readonly closing: (key: string) => boolean,
  ) {}

  private bindings(parent?: string, child?: string) {
    const current = new Map<string, Binding | null>();
    const unverified = new Set<string>();
    this.cache.forEachReady((key, session) => {
      const owner = this.contexts.get(key);
      if (!owner || (parent !== undefined && parent !== owner.sessionId) || this.closing(key) ||
          routeCacheKey(owner.sessionId, owner.routeId) !== key) return;
      let runs;
      try {
        runs = session.subagentRuns();
      } catch {
        // 一条路由无法核实时，不能假设同一父会话内其他路由的运行号唯一。
        unverified.add(owner.sessionId);
        return;
      }
      for (const run of runs) {
        const { status, parentSessionId, parentInvocationId, runId, displayName, agentType, phase } = run;
        if ((status !== "running" && status !== "started") || (child !== undefined && child !== runId) ||
            !validId(runId) || parentSessionId !== owner.sessionId ||
            (run.routeId !== undefined && run.routeId !== owner.routeId) || (run.taskId ?? "") !== owner.taskId) continue;
        const id = JSON.stringify([parentSessionId, runId]);
        if (current.has(id)) {
          current.set(id, null);
          continue;
        }
        const invocation = validId(parentInvocationId);
        current.set(id, { key, session, live: {
          parentSessionId, childId: runId, status, startedAt: run.startedAt,
          ...(invocation && { parentInvocationId }),
          ...(agentType && { agentType }), ...(displayName && { displayName }), ...(phase && { phase }),
          description: typeof run.description === "string" ? run.description.trim().split(/[\r\n]/, 1)[0]!.slice(0, 160) : "",
          canCancel: run.canCancel === true && invocation && run.routeId === owner.routeId,
        } });
      }
    });
    return [...current.values()].filter((value): value is Binding => !!value && !unverified.has(value.live.parentSessionId));
  }

  list(): LiveSubagent[] {
    return this.bindings().map(binding => binding.live);
  }

  cancel(parent: string, child: string, invocation: string): boolean {
    if (!validId(parent) || !validId(child) || !validId(invocation)) return false;
    const [binding] = this.bindings(parent, child);
    return !!binding?.live.canCancel && binding.live.parentInvocationId === invocation &&
      binding.session.cancelSubagent(child, invocation);
  }

  /** 只在启动或续跑时查询登记。此后逐条核对调用，迟到旧事件不能改变新调用。 */
  lifecycle(key: string, sessionId: string, notify: NonNullable<RuntimeHooks["onSubagentLifecycle"]>): SubagentLifecyclePort {
    const active = new Map<string, string | undefined>();
    return {
      emit: event => {
        const { parentSessionId, childId, parentInvocationId, status } = event;
        if (parentSessionId !== sessionId) return;
        if (status === "started" || event.resumed) {
          const [binding] = this.bindings(sessionId, childId);
          if (!binding || binding.key !== key || binding.live.parentInvocationId !== parentInvocationId) return;
          active.set(childId, parentInvocationId);
          notify(event, binding.live.canCancel);
          return;
        }
        if (!active.has(childId) || active.get(childId) !== parentInvocationId) return;
        if (status !== "running") active.delete(childId);
        notify(event);
      },
    };
  }
}

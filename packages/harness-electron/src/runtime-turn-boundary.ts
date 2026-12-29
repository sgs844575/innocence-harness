import type { PermissionOrigin } from "@innocenceharness/harness-permissions";
import type { AgentSession, RunSummary } from "./session";
import { DEFAULT_ROUTE_ID, type RuntimeOptions, type RuntimeSendRequest } from "./runtime-types";

type Boundary = NonNullable<RuntimeOptions["runWithTurn"]>;

/** 在实际运行边界关联已获准调用与工具结果。拒绝、参数校验失败均未执行工具。 */
function listenForEffects(agent: AgentSession, onEffect: (id: string, succeeded: boolean) => void) {
  const pending = new Set<string>();
  return agent.on((event) => {
    if (event.type === "permission" && event.resolution.decision === "allow") {
      const tool = agent.registry.tools.get(event.toolName);
      if (!tool?.readOnly && tool?.sideEffect !== "none") pending.add(event.invocationId ?? event.id);
    }
    if (event.type !== "toolResult") return;
    const id = event.invocationId ?? event.toolCallId;
    if (!pending.delete(id)) return;
    try {
      onEffect(id, !event.isError && (!event.outcome || event.outcome === "success"));
    } catch {
      // 观察端异常不向用户或模型暴露。
    }
  });
}

export async function runAtTurnBoundary(
  boundary: Boundary | undefined,
  agent: AgentSession,
  request: RuntimeSendRequest,
  routeId: string,
  signal: AbortSignal,
  origin: PermissionOrigin,
): Promise<RunSummary> {
  const { sessionId, taskId, messageId: turnId } = request;
  const identity = { sessionId, routeId, ...(taskId && { taskId }) };
  const execute = () => agent.run(request.text, signal, identity, origin);
  if (!boundary || taskId || routeId !== DEFAULT_ROUTE_ID || origin.kind !== "main") return execute();

  // 即使观察端启动或收尾失败，仍然只运行一次，且返回原始结果或原始异常。
  let operation: Promise<RunSummary> | undefined;
  const run: Parameters<Boundary>[1] = (onEffect) => {
    if (!operation) {
      const stop = onEffect && listenForEffects(agent, onEffect);
      operation = execute().finally(stop);
    }
    return operation;
  };
  try {
    await boundary({ sessionId, routeId, turnId, workspaceRoot: agent.workspaceRoot, signal }, run);
  } catch {
    // 失败时复用已有运行；尚未启动才按原路径执行。
  }
  return run();
}

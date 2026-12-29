import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { AutomationDispatchRequest, AutomationTarget } from "@innocenceharness/harness-automation";
import { beginObservedReply, endObservedReply, type ObservedReply } from "./automationReplyObserver";

export interface ManualTurnTarget {
  sessionId: string;
  taskId: string;
  routeId: string;
  text: string;
  messageId: string;
}

export interface ManualTurnLifecycle {
  validate(workspaceRoot?: string): void;
  start(): void;
  dispose(): void;
}

export interface AutomationRuntimePort {
  send(input: ManualTurnTarget & {
    signal: AbortSignal;
    automationId?: string;
    onDisposition?(disposition: "started" | "queued" | "steered"): void;
    beforePrompt?(workspaceRoot?: string): void;
    onStoppedBeforePrompt?(): void;
    onTurnStart?(): void;
  }): Promise<void>;
}

export interface AutomationTurnPorts {
  runtime: AutomationRuntimePort;
  sessionExists(sessionId: string): boolean;
  taskRouteFor(sessionId: string): { taskId: string; routeId: string } | undefined;
  resolveTarget?(sessionId: string): AutomationTarget;
  /** 人工试运行及全部受控来源共用的消息位置预留。 */
  prepareManualTurn?(target: ManualTurnTarget): ManualTurnLifecycle;
}

function unavailable(): never { throw new Error("Automation turn unavailable"); }

/** 旧请求仅采用宿主绑定。受控请求还必须与登记时的会话、目录及任务证据一致。 */
function route(ports: AutomationTurnPorts, request: AutomationDispatchRequest, expected?: AutomationTarget) {
  const { sessionId } = request;
  if (!ports.sessionExists(sessionId)) throw new Error("automation session not found");
  const binding = ports.taskRouteFor(sessionId);
  const taskId = binding?.taskId ?? "";
  const routeId = binding?.routeId ?? "main";
  if (expected && (expected.sessionId !== sessionId || expected.taskId !== taskId || expected.routeId !== routeId ||
      (request.taskId ?? "") !== taskId || request.routeId !== routeId ||
      (ports.resolveTarget && !isDeepStrictEqual(expected, ports.resolveTarget(sessionId))))) unavailable();
  return { sessionId, taskId, routeId };
}

/** 仅本次请求拥有取消信号。排队中不占次数，实际写入提示前计数，提示写稳后才发布消息。 */
export async function sendAutomationTurn(
  ports: AutomationTurnPorts, request: AutomationDispatchRequest, text: string, collectText: boolean,
): Promise<ObservedReply> {
  const { execution, signal } = request;
  const expected = execution && { ...execution.target };
  const messageId = execution ? execution.id : "automation_" + request.automationId + "_" + randomUUID();
  if (execution && (!messageId || !ports.prepareManualTurn)) unavailable();
  const target = { ...route(ports, request, expected), text, messageId };
  let turn: ManualTurnLifecycle | undefined;
  let counted = false;
  let published = false;
  let closed = false;
  let failed = false;
  let stopped = false;

  function controlled(phase: "dequeue" | "prompt" | "publish", workspaceRoot?: string) {
    if (closed || stopped || failed || !turn || !execution || published) unavailable();
    try {
      signal.throwIfAborted();
      if ((phase === "publish") !== counted) unavailable();
      route(ports, request, expected);
      turn.validate(workspaceRoot);
      signal.throwIfAborted();
      if (phase === "prompt") {
        execution.start();
        counted = true;
      } else if (phase === "publish") {
        turn.start();
        published = true;
      }
    } catch {
      failed = true;
      unavailable();
    }
  }

  beginObservedReply(messageId, collectText, execution ? () => published : undefined);
  let reply: ObservedReply;
  try {
    signal.throwIfAborted();
    if (execution || request.runOnce) turn = ports.prepareManualTurn?.({ ...target });
    if (execution && !turn) unavailable();
    await ports.runtime.send({
      ...target, signal,
      ...(execution ? {
        automationId: request.automationId,
        onDisposition: (disposition) => {
          if (disposition === "steered") unavailable();
          if (disposition === "started") controlled("dequeue");
        },
        beforePrompt: (workspaceRoot) => controlled("prompt", workspaceRoot),
        onStoppedBeforePrompt: () => { if (!counted && !closed) stopped = true; },
        onTurnStart: () => controlled("publish"),
      } : turn ? {
        onDisposition: (disposition) => { if (disposition === "started") turn!.validate(); },
        beforePrompt: (workspaceRoot) => turn!.validate(workspaceRoot),
        onTurnStart: () => turn!.start(),
      } : {}),
    });
  } catch (error) {
    if (!execution) throw error;
    failed = true;
  } finally {
    closed = true;
    reply = endObservedReply(messageId);
    turn?.dispose();
  }
  if (stopped) reply.terminal = "aborted";
  if (failed) reply.errored = true;
  return reply;
}

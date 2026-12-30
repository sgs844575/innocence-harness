// Harness-event → host-hook translation (split from runtime.ts by
// responsibility): maps one AgentSession event onto the streaming UI hooks
// (text deltas, thinking, structured tool parts, compaction/error notices).
import { validToolOutcome, type HarnessEvent } from "@innocenceharness/harness-session";
import type { ContextUsageSnapshot } from "@innocenceharness/harness-context-meter";
import type { RuntimeHooks, RuntimePermissionEvent } from "./runtime-types";

export function toRuntimePermissionEvent(
  event: Extract<HarnessEvent, { type: "permission" }>,
): RuntimePermissionEvent {
  return {
    type: "permission",
    id: event.id,
    ...(event.invocationId !== undefined ? { invocationId: event.invocationId } : {}),
    toolName: event.toolName,
    ...(event.origin ? { origin: event.origin } : {}),
    resolution: {
      via: event.resolution.via,
      decision: event.resolution.decision,
      ...(event.resolution.source ? { source: event.resolution.source } : {}),
      ...(event.resolution.precheck ? { precheck: event.resolution.precheck } : {}),
    },
  };
}

export function forwardHarnessEvent(
  hooks: RuntimeHooks,
  sessionId: string,
  messageId: string,
  event: HarnessEvent,
  onContextUsage?: (sessionId: string, snapshot: ContextUsageSnapshot) => void,
): void {
  switch (event.type) {
    case "token":
      hooks.onDelta(sessionId, messageId, event.text);
      break;
    case "thinking":
      hooks.onThinking(sessionId, messageId, event.text);
      break;
    case "toolCall":
      hooks.onTool(sessionId, messageId, {
        type: "toolCall",
        id: event.id,
        toolName: event.call.toolName,
        args: event.call.args,
        invocationId: event.invocationId,
      });
      break;
    case "toolResult":
      hooks.onTool(sessionId, messageId, {
        type: "toolResult",
        toolCallId: event.toolCallId,
        content: event.content,
        ...(validToolOutcome(event.outcome, event.isError) && { outcome: event.outcome }),
        ...(event.previewRef ? { previewRef: event.previewRef } : {}),
        isError: event.isError === true,
        durationMs: event.durationMs,
        invocationId: event.invocationId,
      });
      break;
    case "contextUsage":
      onContextUsage?.(sessionId, event.snapshot);
      break;
    case "permission":
      hooks.onPermission?.(sessionId, messageId, toRuntimePermissionEvent(event));
      break;
    case "compaction":
      hooks.onDelta(sessionId, messageId, "\n\n> 🗜️ 已压缩较早的对话历史\n");
      break;
    case "error":
      hooks.onDelta(sessionId, messageId, `\n\n> ⚠️ ${event.message}\n`);
      break;
    default:
      break;
  }
}

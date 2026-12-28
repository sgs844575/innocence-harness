import type { SharedV3ProviderOptions } from "@ai-sdk/provider";
import type { AssistantContent, ModelMessage, ToolContent, UserContent } from "ai";

/**
 * Attaches cache breakpoints to shallow copies of the marked messages' last
 * parts: the last message (rolling prefix boundary) and, when the tail holds a
 * final assistant message, the message before it (previous-turn checkpoint —
 * the position the previous request's last-message breakpoint already cached).
 * The input messages and their parts are never mutated: only the marked
 * messages and their last parts are copied. Returns the input array unchanged
 * when there is no part to attach to.
 */
export function withCacheBreakpoints(
  messages: ModelMessage[],
  providerOptions: SharedV3ProviderOptions,
): ModelMessage[] {
  if (messages.length === 0) return messages;

  // Previous-turn checkpoint: the message right before the final assistant
  // message (skipped when the assistant is first or absent — the first-turn
  // tail has no earlier boundary worth pinning).
  let checkpointIndex = -1;
  for (let i = messages.length - 2; i >= 0; i--) {
    if (messages[i]!.role === "assistant") {
      checkpointIndex = i - 1;
      break;
    }
  }
  const lastIndex = messages.length - 1;
  const indices =
    checkpointIndex >= 0 && checkpointIndex !== lastIndex
      ? [checkpointIndex, lastIndex]
      : [lastIndex];

  const result = messages.slice();
  for (const index of indices) {
    const marked = withMessageBreakpoint(result[index]!, providerOptions);
    if (marked !== result[index]) result[index] = marked;
  }
  return result;
}

/** Attaches the breakpoint to a shallow copy of one message's last part. */
function withMessageBreakpoint(
  message: ModelMessage,
  providerOptions: SharedV3ProviderOptions,
): ModelMessage {
  let patched: ModelMessage;
  switch (message.role) {
    case "user":
      patched =
        typeof message.content === "string"
          ? { ...message, content: [{ type: "text", text: message.content, providerOptions }] }
          : { ...message, content: patchUserContent(message.content, providerOptions) };
      break;
    case "assistant":
      patched =
        typeof message.content === "string"
          ? { ...message, content: [{ type: "text", text: message.content, providerOptions }] }
          : { ...message, content: patchAssistantContent(message.content, providerOptions) };
      break;
    case "tool":
      patched = { ...message, content: patchToolContent(message.content, providerOptions) };
      break;
    case "system":
      return message;
  }
  return patched;
}

function patchUserContent(
  parts: Exclude<UserContent, string>,
  providerOptions: SharedV3ProviderOptions,
): Exclude<UserContent, string> {
  return parts.map((part, index) =>
    index === parts.length - 1
      ? { ...part, providerOptions: { ...part.providerOptions, ...providerOptions } }
      : part,
  );
}

function patchAssistantContent(
  parts: Exclude<AssistantContent, string>,
  providerOptions: SharedV3ProviderOptions,
): Exclude<AssistantContent, string> {
  return parts.map((part, index) =>
    index === parts.length - 1 && part.type !== "tool-approval-request"
      ? { ...part, providerOptions: { ...part.providerOptions, ...providerOptions } }
      : part,
  );
}

function patchToolContent(
  parts: ToolContent,
  providerOptions: SharedV3ProviderOptions,
): ToolContent {
  return parts.map((part, index) =>
    index === parts.length - 1 && part.type !== "tool-approval-response"
      ? { ...part, providerOptions: { ...part.providerOptions, ...providerOptions } }
      : part,
  );
}

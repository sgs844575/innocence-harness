import type { ChatInputReturnedEvent, ChatMessage } from "../../../shared/ipc";
import type { ChatStreamState } from "./chatStream";

function isPending(message: ChatMessage, promptId: string, messageId?: string) {
  return message.role === "user" ? message.id === promptId :
    message.id === messageId && !message.completion && !message.parts.length;
}

/** 只撤具体的一组占位。较新的发送可能还在等待主进程确认，不能随旧回执清除。 */
export function withdrawPrompt(
  state: ChatStreamState, promptId: string, running: boolean, messageId?: string,
): ChatStreamState {
  const at = state.messages.findIndex((m) => isPending(m, promptId, messageId));
  if (at < 0) return state;
  const messages = state.messages.filter((m) => !isPending(m, promptId, messageId));
  const localSubmissions = state.localSubmissions?.filter((id) => id !== promptId);
  return {
    ...state, messages, localSubmissions,
    queuedOrder: state.queuedOrder?.filter((id) => id !== promptId && id !== messageId),
    streaming: running || !!localSubmissions?.length || messages.some((m) => m.role === "assistant" && m.streaming === true),
  };
}

/** 历史读取开始在先，主机撤回通知到达在先。过滤旧回包中尚未撤掉的临时消息。 */
export function omitReturned(messages: ChatMessage[], returned: readonly ChatInputReturnedEvent[]) {
  if (!returned.length) return messages;
  return messages.filter((m) => !returned.some((event) => isPending(m, event.promptId, event.messageId)));
}

// 只计算编辑重发的截断点，不提前改动会话。转录替换成功后才能提交截断。
import type { ChatMessage } from "../shared/ipc";
import { prefixAtPrompt } from "./sessionTurnIdentity";

export interface SessionRewind {
  /** 截断点之前保留的消息（供调用方重写转录与计算内存回退锚点）。 */
  keptMessages: ChatMessage[];
  /** 运行时回退到的用户轮数。 */
  keptUserTurns: number;
}

/** 与 rewindHistory 和转录解码一致，纯工具结果不开轮。 */
export function startsUserTurn(message: ChatMessage): boolean {
  return message.role === "user" &&
    message.parts.some((p) => p.type === "attachment" || (p.type === "text" && p.text.length > 0));
}

export function planSessionRewind(messages: readonly ChatMessage[], fromMessageId: string): SessionRewind | undefined {
  const index = messages.findIndex((m) => m.id === fromMessageId);
  if (index < 0) return undefined;
  const keptMessages = prefixAtPrompt(messages, index, false);
  return {
    keptMessages,
    keptUserTurns: keptMessages.filter(startsUserTurn).length,
  };
}

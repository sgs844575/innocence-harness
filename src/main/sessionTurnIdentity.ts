import type { ChatMessage } from "../shared/ipc";

// 只在宿主把助手对象绑定到持久轮次。乐观消息、重建的显示编号和旧快照都不能反推身份。
const turns = new WeakMap<ChatMessage, string>();
const prompts = new WeakMap<ChatMessage, string>();

export function bindSessionTurn(message: ChatMessage, turnId: string): void {
  if (message.role === "assistant" && turnId && !turnId.includes("\0")) turns.set(message, turnId);
}

export function sessionTurnId(message: ChatMessage): string | undefined {
  return turns.get(message);
}

export function bindPromptTurn(message: ChatMessage, turnId?: string): void {
  if (turnId) prompts.set(message, turnId);
  else prompts.delete(message);
}

export function belongsToReply(input: ChatMessage, reply: ChatMessage): boolean {
  const turnId = prompts.get(input);
  return turnId !== undefined && turnId === turns.get(reply);
}

/** 插话前的回复占位可能带有插话后产生的文件记录。保留消息，副本不继承跨切口的快照身份。 */
export function prefixAtPrompt(messages: readonly ChatMessage[], cut: number, includePrompt: boolean): ChatMessage[] {
  const prefix = messages.slice(0, includePrompt ? cut + 1 : cut);
  const input = messages[cut]!;
  if (prompts.has(input)) {
    const partial = prefix.findIndex((message) => belongsToReply(input, message));
    if (partial >= 0) prefix[partial] = { ...prefix[partial]! };
  }
  return prefix;
}

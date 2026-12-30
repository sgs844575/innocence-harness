import type { ChatMessage } from "../shared/ipc";

// 只在宿主把助手对象绑定到持久轮次。乐观消息、重建的显示编号和旧快照都不能反推身份。
const turns = new WeakMap<ChatMessage, string>();
const prompts = new WeakMap<ChatMessage, string>();
const partialReplies = new WeakMap<ChatMessage, string>();

/** 截断副本只能帮实时首问核实输入，绝不具备整轮文件审查身份。 */
export function partialReplySource(message: ChatMessage): string | undefined {
  return partialReplies.get(message);
}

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

/** 中断后可能只留下用户块。只使用水合或插话时已核实的真实轮次。 */
export function promptTurnId(message: ChatMessage): string | undefined {
  return message.role === "user" ? prompts.get(message) : undefined;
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
    if (partial >= 0) {
      const original = prefix[partial]!;
      prefix[partial] = { ...original };
      partialReplies.set(prefix[partial]!, sessionTurnId(original)!);
    }
  }
  return prefix;
}

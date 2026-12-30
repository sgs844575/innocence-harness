import type { Provider } from "@innocenceharness/harness-providers";
import type { Message } from "./types";

export interface MessageProcessorContext {
  /** 实际发起本轮的子代理。不能从父调用编号推断。 */
  readonly childId?: string;
  /** 只登记本处理器追加的原片段。执行循环实际入账且文字未变时才通知。 */
  readonly onInputAppended?: (part: { type: "text"; text: string }, ack: () => void) => void;
  signal: AbortSignal;
  provider: Provider;
  scope: {
    sessionId: string;
  };
  /**
   * Optional read-only view of the session's stored messages. The host that
   * runs the pipeline derives it from its real history storage (the session
   * spine returns a fresh snapshot per call). Optional on purpose: hosts and
   * test fakes that keep no ledger omit it, and processors must read a
   * missing accessor as "history unavailable", never as "empty history".
   */
  history?: () => readonly Message[];
}

export interface MessageProcessor {
  name: string;
  order: number;
  /**
   * False = parent-session only: the spawner drops it from the processor set
   * inherited by subagent children. Parent-scoped processors (for example a
   * subagent progress drain) must opt out — a child's first input would
   * otherwise consume the parent's pending notes.
   */
  inheritToSubagents?: boolean;
  process(message: Message, context: MessageProcessorContext): Promise<Message>;
}

// 处理器可能保留登记函数。返回时断开转发，后续处理器不能替它补登。
function inputRegistration(forward: MessageProcessorContext["onInputAppended"]) {
  const register: NonNullable<typeof forward> = (part, ack) => {
    if (!forward) return;
    try {
      void Promise.resolve(forward(part, ack)).catch(() => {});
    } catch { /* 观察失败不改变处理结果 */ }
  };
  return { register, close() { forward = undefined; } };
}

export async function processMessage(
  message: Message,
  processors: readonly MessageProcessor[],
  context: MessageProcessorContext,
): Promise<Message> {
  const ordered = processors
    .map((processor, index) => ({ processor, index }))
    .sort((a, b) => a.processor.order - b.processor.order || a.index - b.index);

  let current = message;
  for (const { processor } of ordered) {
    if (!context.onInputAppended) {
      current = await processor.process(current, context);
      continue;
    }
    const registration = inputRegistration(context.onInputAppended);
    try {
      current = await processor.process(current, { ...context, onInputAppended: registration.register });
    } finally {
      registration.close();
    }
  }
  return current;
}

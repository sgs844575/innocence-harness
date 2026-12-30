import type { ChatQuestionEvent } from "../../../shared/ipc";
import { validToolId } from "../../../shared/toolIdentity";

export type ToolQuestionLocation = Pick<ChatQuestionEvent,
  "sessionId" | "messageId" | "kind" | "invocationId" | "origin"> & { extension?: { connectionId: string } };

/** 普通问题、连接授权和只有旧编号的记录不证明某一条扩展调用正在等待回答。 */
export function extensionInvocation(question?: ToolQuestionLocation | null): string | undefined {
  if (question?.kind === "question" && validToolId(question.extension?.connectionId)
      && validToolId(question.invocationId)) return question.invocationId;
}

/** 一份主/辅助会话流只发布一张有效问题卡。子轨迹只观察其归属，不读取题目或参与答复。 */
export class ChildToolQuestions {
  private readonly cards = new Map<string, ToolQuestionLocation>();
  private readonly listeners = new Set<(sessionId: string) => void>();
  private disposed = false;

  forSession(sessionId: string) {
    return this.cards.get(sessionId);
  }

  subscribe(listener: (sessionId: string) => void) {
    if (this.disposed) return () => {};
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  observe(sessionId: string | null, event: ChatQuestionEvent | null) {
    const invocationId = extensionInvocation(event);
    if (this.disposed || !sessionId || sessionId !== event?.sessionId || !invocationId || !event.extension ||
        event.origin?.kind !== "subagent" || !validToolId(event.origin.childId)) return;
    const card: ToolQuestionLocation = {
      sessionId, messageId: event.messageId, kind: event.kind, invocationId,
      extension: { connectionId: event.extension.connectionId },
      origin: { kind: "subagent", childId: event.origin.childId },
    };
    this.cards.set(sessionId, card);
    this.listeners.forEach(listener => listener(sessionId));
    return () => {
      if (this.cards.get(sessionId) !== card) return;
      this.cards.delete(sessionId);
      this.listeners.forEach(listener => listener(sessionId));
    };
  }

  dispose() {
    this.disposed = true;
    this.cards.clear();
    this.listeners.clear();
  }
}

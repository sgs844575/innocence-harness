import type { ChatInputReturnedEvent } from "../shared/ipc";
import type { PendingInputRecord } from "./pendingInputStore";
import { getSession } from "./sessions";

/** 会话时间线的临时占位从接收开始，到真实提示入账或投递退回为止。 */
export function createPendingInputTimeline(returned?: (event: ChatInputReturnedEvent) => void) {
  const live = new Map<string, { sessionId: string; messageId: string; promptId?: string; confirmed: boolean }>();

  function withdraw(sessionId: string, promptId: string, messageId: string) {
    const session = getSession(sessionId);
    if (!session) return;
    const streaming = session.messages.some((item) => item.role === "assistant" && item.streaming === true);
    returned?.({ sessionId, promptId, messageId, streaming });
  }

  return {
    withdraw,
    active: (sessionId: string) => [...live.values()].some((item) => item.sessionId === sessionId),
    provisional: (sessionId: string, messageId: string) => [...live.values()].some((item) =>
      !item.confirmed && item.sessionId === sessionId && (item.messageId === messageId || item.promptId === messageId)),
    has: (id: string) => live.has(id),
    any: () => live.size > 0,
    begin(record: PendingInputRecord, messageId: string, promptId?: string) {
      live.set(record.id, { sessionId: record.sessionId, messageId, promptId, confirmed: false });
    },
    confirm(id: string) {
      const item = live.get(id);
      if (item) item.confirmed = true;
    },
    finish(id: string) {
      const item = live.get(id);
      live.delete(id);
      return item?.confirmed === true;
    },
  };
}

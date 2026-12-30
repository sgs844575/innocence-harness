import { createContext, useContext, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import type { ChatQuestionEvent } from "../../../../../shared/ipc";
import { samePendingRequest, type PendingRequestItem } from "../../../../../shared/pendingRequestsIpc";
import { api, hasBridge } from "../../../lib/ipc";
import { usePendingCards } from "../context";
import { createQuestionDrafts } from "./questionDrafts";

const Drafts = createContext<ReturnType<typeof createQuestionDrafts> | undefined>(undefined);

export function QuestionDraftProvider({ children }: { children: ReactNode }) {
  const [drafts] = useState(createQuestionDrafts);
  const active = useRef<PendingRequestItem[]>([]);
  const cards = usePendingCards();
  useLayoutEffect(() => {
    // 即使所属会话已卸载，或问题在两次聚合读取间已结束，也能按原请求回收。
    if (hasBridge()) return api.onChatQuestionSettled?.(drafts.settle);
  }, [drafts]);

  useLayoutEffect(() => {
    if (!cards?.ready) return;
    // 仅移除上次确认在场、本次已撤下的原卡。旧清单可能尚未包含刚收到的问题。
    const current = cards.items.filter(item => item.kind !== "permission");
    for (const previous of active.current) {
      if (!current.some(item => samePendingRequest(previous, item))) drafts.settle(previous);
    }
    active.current = current;
  }, [cards?.items, cards?.ready, drafts]);
  return <Drafts.Provider value={drafts}>{children}</Drafts.Provider>;
}

export function useQuestionDraft(request: ChatQuestionEvent) {
  const shared = useContext(Drafts);
  const local = useMemo(createQuestionDrafts, [request.sessionId, request.requestId]);
  const card = useMemo(() => (shared ?? local).card(request), [shared, local, request]);
  const draft = useSyncExternalStore(card.subscribe, card.snapshot, card.snapshot);
  return { ...draft, ...card };
}

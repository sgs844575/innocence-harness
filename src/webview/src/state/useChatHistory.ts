import { useCallback, useEffect, useRef, useState, type Dispatch } from "react";
import type { ChatContextUsageSnapshot, ChatMessage } from "../../../shared/ipc";
import { api, hasBridge } from "../lib/ipc";
import type { ChatStreamAction } from "./chatStream";

export interface HistoryRecovery {
  pending: boolean;
  retry: () => void;
}

interface ReadState {
  id: string;
  phase: "loading" | "failed" | "retrying" | "ready";
}

/** 读取令牌还区分离开再返回同一会话的两次请求。重试只替换消息，不清空审批、问题及其草稿。 */
export function useChatHistory(activeId: string | null, dispatch: Dispatch<ChatStreamAction>) {
  const current = useRef<ReadState | null>(null);
  const [read, setRead] = useState<ReadState | null>(null);
  const liveUsage = useRef(0);
  const receiveUsage = useCallback((snapshot: ChatContextUsageSnapshot) => {
    liveUsage.current += 1;
    dispatch({ type: "context-usage", snapshot });
  }, [dispatch]);

  const load = useCallback(async (request: ReadState, beforeResend?: ChatMessage[]) => {
    const usageVersion = liveUsage.current;
    current.current = request;
    if (!beforeResend) setRead(request);
    let messages: ChatMessage[];
    try {
      messages = await api.listMessages(request.id);
    } catch {
      if (current.current !== request) return;
      // 编辑重发的回读也可能失败，撤销乐观截断时仍保留最近一次已知历史。
      if (beforeResend) dispatch({ type: "load-history", messages: beforeResend });
      current.current = { id: request.id, phase: "failed" };
      setRead(current.current);
      return;
    }
    if (current.current !== request) return;
    dispatch({ type: "load-history", messages });
    const ready: ReadState = { id: request.id, phase: "ready" };
    current.current = ready;
    setRead(ready);
    // 历史和计量共用转录。每次成功读取后再查询，期间的实时推送始终优先。
    if (liveUsage.current !== usageVersion) return;
    void api.queryContextUsage(request.id).then((snapshot) => {
      if (current.current === ready && liveUsage.current === usageVersion) {
        dispatch({ type: "context-usage", snapshot: snapshot ?? null });
      }
    }).catch(() => undefined);
  }, [dispatch]);

  useEffect(() => {
    dispatch({ type: "reset" });
    if (activeId && hasBridge()) void load({ id: activeId, phase: "loading" });
    else setRead(null);
    return () => { current.current = null; };
  }, [activeId, dispatch, load]);

  const historyLoading = activeId !== null && (read?.id !== activeId || read.phase === "loading");
  const historyRecovery: HistoryRecovery | undefined = read && read.id === activeId
    && (read.phase === "failed" || read.phase === "retrying")
    ? {
        pending: read.phase === "retrying",
        retry() {
          if (current.current === read && read.phase === "failed") void load({ id: read.id, phase: "retrying" });
        },
      }
    : undefined;

  const restoreAfterResend = useCallback((id: string, messages: ChatMessage[]) => {
    if (read?.id === id && read === current.current) return load({ id, phase: "loading" }, messages);
  }, [read, load]);

  return { historyLoading, historyRecovery, restoreAfterResend, receiveUsage };
}

import { useCallback, useEffect, useRef, useState, type Dispatch } from "react";
import type { ChatContextUsageSnapshot, ChatInputReturnedEvent, ChatMessage } from "../../../shared/ipc";
import { omitReturned } from "./withdrawPrompt";
import { api, hasBridge } from "../lib/ipc";
import type { TerminalReply } from "./chatAutomation";
import type { ChatStreamAction } from "./chatStream";

export interface HistoryRecovery {
  pending: boolean;
  retry: () => void;
}

interface ReadState {
  id: string;
  phase: "loading" | "failed" | "retrying" | "ready";
}

type ReplyEvent = Extract<ChatStreamAction, { type: "automation-started" | "input-returned" | "done" | "error" | "delta" | "thinking" | "tool" }>;

/** 读取令牌还区分离开再返回同一会话的两次请求。重试只替换消息，不清空审批、问题及其草稿。 */
export function useChatHistory(activeId: string | null, dispatch: Dispatch<ChatStreamAction>) {
  const current = useRef<ReadState | null>(null);
  const [read, setRead] = useState<ReadState | null>(null);
  const pending = useRef<{
    starts: Set<string>; progress: Set<string>; ended: Map<string, TerminalReply>; returned: ChatInputReturnedEvent[];
  } | null>(null);
  const overlaps = useRef(new Map<string, { checking: boolean; error?: string }>());
  const receiveReply = useCallback((event: ReplyEvent) => {
    dispatch(event);
    const waiting = pending.current;
    if (waiting) {
      if (event.type === "input-returned") waiting.returned.push(event.event);
      else if (event.type === "automation-started") waiting.starts.add(event.event.assistant.id);
      else if (event.type === "delta" || event.type === "thinking" || event.type === "tool") waiting.progress.add(event.messageId);
      else if (!waiting.starts.has(event.messageId)) {
        const terminal = waiting.ended.get(event.messageId) ?? {};
        if (event.type === "done") terminal.completion = event.completion;
        else terminal.error = event.error;
        waiting.ended.set(event.messageId, terminal);
      }
      return;
    }
    // 真实重复的文本无法仅靠字符串判断是否已包含在回包中，每条重叠回复只核对一次。
    const ready = current.current;
    if (ready?.phase !== "ready" || (event.type !== "done" && event.type !== "error")) return;
    const overlap = overlaps.current.get(event.messageId);
    if (!overlap) return;
    if (event.type === "error") overlap.error = event.error;
    if (overlap.checking) return;
    overlap.checking = true;
    void api.listMessages(ready.id).then((messages) => {
      if (current.current !== ready) return;
      const message = messages.find((m) => m.id === event.messageId && m.role === "assistant" && !m.streaming && m.parts.length);
      if (message) dispatch({ type: "confirm-reply", message, error: overlap.error });
    }).catch(() => undefined).finally(() => {
      if (current.current === ready) overlaps.current.delete(event.messageId);
    });
  }, [dispatch]);
  const liveUsage = useRef(0);
  const receiveUsage = useCallback((snapshot: ChatContextUsageSnapshot) => {
    liveUsage.current += 1;
    dispatch({ type: "context-usage", snapshot });
  }, [dispatch]);

  const load = useCallback(async (request: ReadState, beforeResend?: ChatMessage[]) => {
    const usageVersion = liveUsage.current;
    current.current = request;
    const ended = new Map<string, TerminalReply>();
    const waiting = { starts: new Set<string>(), progress: new Set<string>(), ended, returned: [] as ChatInputReturnedEvent[] };
    pending.current = waiting;
    overlaps.current.clear();
    if (!beforeResend) setRead(request);
    let messages: ChatMessage[];
    try {
      messages = await api.listMessages(request.id);
    } catch {
      if (current.current !== request) return;
      pending.current = null;
      // 编辑重发的回读也可能失败，撤销乐观截断时仍保留最近一次已知历史。
      if (beforeResend) dispatch({ type: "load-history", messages: omitReturned(beforeResend, waiting.returned), ended });
      current.current = { id: request.id, phase: "failed" };
      setRead(current.current);
      return;
    }
    if (current.current !== request) return;
    // 切入时错过启动事件，且回包里的占位已在本地结束。至多补读一次，只更新这些回复。
    if (messages.some((message) => message.streaming && ended.has(message.id))) {
      try {
        const latest = await api.listMessages(request.id);
        const finals = new Map(latest.filter((message) => message.role === "assistant" && !message.streaming
          && ended.has(message.id)).map((message) => [message.id, message]));
        messages = messages.map((message) => message.streaming ? finals.get(message.id) ?? message : message);
      } catch {
        // 已有可用历史，补读失败时仍用实时事件关闭旧占位。
      }
      if (current.current !== request) return;
    }
    const progress = new Set<string>();
    for (const { id, role, streaming, parts } of messages) {
      if (role !== "assistant" || !streaming || waiting.starts.has(id) || ended.has(id) || !waiting.progress.has(id)) continue;
      progress.add(id);
      if (parts.length) overlaps.current.set(id, { checking: false });
    }
    pending.current = null;
    dispatch({ type: "load-history", messages: omitReturned(messages, waiting.returned), ended, progress });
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
    return () => { current.current = null; pending.current = null; overlaps.current.clear(); };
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

  return { historyLoading, historyRecovery, restoreAfterResend, receiveUsage, receiveReply };
}

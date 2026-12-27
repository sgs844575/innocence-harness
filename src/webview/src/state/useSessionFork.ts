// 文本分叉只允许一份在途请求。离开来源后保留创建结果，不抢回导航。
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { ChatMessage, Session } from "../../../shared/ipc";
import { api, hasBridge } from "../lib/ipc";

export interface SessionForkNotice {
  key: string;
  id: number;
}

export interface SessionForkOptions {
  activeId: string | null;
  isChatView: boolean;
  messages: readonly ChatMessage[];
  streaming: boolean;
  selectSession: (id: string) => void;
}

export interface SessionForkController {
  request: (messageId: string) => void;
  pending: boolean;
  inProgress: boolean;
  notice: SessionForkNotice | null;
}

interface PendingFork {
  originId: string;
  leftOrigin: boolean;
}

const NOTICE_DURATION = 4000;

export function useSessionFork({
  activeId,
  isChatView,
  messages,
  streaming,
  selectSession,
}: SessionForkOptions): SessionForkController {
  const [progress, setProgress] = useState<"idle" | "here" | "away">("idle");
  const pendingRef = useRef<PendingFork | null>(null);
  const routeRef = useRef({ activeId, isChatView, selectSession });
  const [notice, setNotice] = useState<SessionForkNotice | null>(null);
  const noticeIdRef = useRef(0);
  const mountedRef = useRef(false);

  useEffect(() => {
    if (!notice) return;
    const timer = window.setTimeout(() => setNotice(null), NOTICE_DURATION);
    return () => window.clearTimeout(timer);
  }, [notice]);

  useLayoutEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      pendingRef.current = null;
    };
  }, []);

  useLayoutEffect(() => {
    routeRef.current = { activeId, isChatView, selectSession };
    const pending = pendingRef.current;
    if (pending && !pending.leftOrigin && (activeId !== pending.originId || !isChatView)) {
      // 即使稍后又回到来源会话，也不再自动跳转。
      pending.leftOrigin = true;
      setProgress("away");
    }
  }, [activeId, isChatView, selectSession]);

  const request = useCallback((messageId: string) => {
    if (!mountedRef.current || pendingRef.current || routeRef.current.activeId !== activeId) return;
    const notify = (key: string) => setNotice({ key, id: ++noticeIdRef.current });
    if (activeId === null || !routeRef.current.isChatView || !hasBridge()) {
      notify("chat.fork.failed");
      return;
    }
    if (streaming) {
      notify("chat.fork.running");
      return;
    }
    if (messages.find((message) => message.id === messageId)?.role !== "user") {
      notify("chat.fork.failed");
      return;
    }

    const pending: PendingFork = { originId: activeId, leftOrigin: false };
    pendingRef.current = pending;
    setProgress("here");
    const create = async () => {
      let child: Session | null;
      try {
        child = await api.forkSession(pending.originId, { upToMessageId: messageId });
      } catch {
        child = null;
      }
      if (pendingRef.current !== pending) return;
      pendingRef.current = null;
      setProgress("idle");
      if (typeof child?.id !== "string" || !child.id.trim() || child.id === pending.originId) {
        notify("chat.fork.failed");
      } else if (pending.leftOrigin || !hasBridge()) {
        notify("chat.fork.createdElsewhere");
      } else {
        routeRef.current.selectSession(child.id);
        notify("chat.fork.created");
      }
    };
    void create();
  }, [activeId, messages, streaming]);

  return { request, pending: progress !== "idle", inProgress: progress === "here", notice };
}

// 会话估算：打开与轮结束/截断/设置回读时读取；所有响应按会话和请求班次隔离。
import { useCallback, useEffect, useRef, useState } from "react";
import type { InnocenceCodeApi, SessionCostEstimate } from "../../../shared/ipc";

interface SessionCostState {
  sessionId: string;
  cost?: SessionCostEstimate;
}

export interface SessionCostController {
  cost?: SessionCostEstimate;
  refresh: (force?: boolean) => void;
}

export function useSessionCost({
  sessionId,
  refreshKey,
}: {
  sessionId: string | null;
  refreshKey: string;
}): SessionCostController {
  const [state, setState] = useState<SessionCostState>({ sessionId: sessionId ?? "" });
  const requestRef = useRef(0);
  const sessionRef = useRef(sessionId);
  sessionRef.current = sessionId;
  const inFlightRef = useRef<{ sessionId: string; promise: Promise<SessionCostEstimate> } | null>(null);
  const refreshRef = useRef<() => void>(() => {});

  const refresh = useCallback((force = false) => {
    // 迟到回调可能仍持有旧会话闭包；不能据此重新请求或覆盖新会话。
    if (sessionRef.current !== sessionId) return;
    const bridge = window.innocencecode as Partial<InnocenceCodeApi> | undefined;
    if (sessionId === null || typeof bridge?.getSessionCost !== "function") {
      requestRef.current += 1;
      inFlightRef.current = null;
      setState({ sessionId: sessionId ?? "" });
      return;
    }
    const request = ++requestRef.current;
    const currentSession = sessionId;
    // 轮边界复用在途请求；设置保存后的显式刷新必须读取最新单价。
    const pending = !force && inFlightRef.current?.sessionId === currentSession
      ? inFlightRef.current.promise
      : bridge.getSessionCost(currentSession);
    inFlightRef.current = { sessionId: currentSession, promise: pending };
    void pending
      .then((cost) => {
        if (requestRef.current === request && sessionRef.current === currentSession) {
          setState({ sessionId: currentSession, ...(cost ? { cost } : {}) });
        }
      })
      .catch(() => {
        // 估算失败不破坏聊天；已有合计保留到下一次成功读取。
      })
      .finally(() => {
        if (inFlightRef.current?.promise === pending) inFlightRef.current = null;
      });
  }, [sessionId]);
  refreshRef.current = refresh;

  useEffect(() => {
    refresh();
    return () => {
      requestRef.current += 1;
      inFlightRef.current = null;
    };
  }, [refresh, refreshKey]);

  // 会话切换在 effect 前就隐藏旧合计，避免一帧跨会话串价。
  const cost = state.sessionId === sessionId ? state.cost : undefined;
  return { cost, refresh: refreshRef.current };
}

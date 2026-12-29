import { useCallback, useEffect, useRef, useState } from "react";
import type { TurnReviewQuery, TurnReviewView } from "../../../shared/turnReviewIpc";
import { api, hasBridge } from "../lib/ipc";

export type OpenTurnReview = (messageId: string, trigger: HTMLButtonElement, path?: string) => void;
type Target = TurnReviewQuery & { sequence: number; path?: string };

export function loadTurnReview(query: TurnReviewQuery): Promise<TurnReviewView> {
  if (!hasBridge()) return Promise.resolve({ state: "missing", issues: [], files: [] });
  return api.turnReview(query);
}

/** 聊天按钮与工作区胶囊复用同一个更改页签，重复点击也能重新定位并回到触发处。 */
export function useTurnReview(
  sessionId: string | null, dockOpen: boolean, openTab: (kind: "review") => void, selected = true,
) {
  const [target, setTarget] = useState<Target>();
  const serial = useRef(0);
  const origin = useRef<HTMLButtonElement | null>(null);
  const openTurn = useCallback<OpenTurnReview>((messageId, trigger, path) => {
    if (!sessionId) return;
    origin.current = trigger;
    setTarget({ sessionId, messageId, sequence: ++serial.current, path });
    openTab("review");
  }, [openTab, sessionId]);
  const openWorkspace = useCallback(() => {
    // 文件浮层收起后，保留仍在聊天中的胶囊作为返回位置。
    origin.current = document.activeElement instanceof HTMLButtonElement ? document.activeElement : null;
    if (sessionId) setTarget({ sessionId, messageId: "", sequence: ++serial.current });
    openTab("review");
  }, [openTab, sessionId]);
  useEffect(() => {
    if (!target || (dockOpen && selected && sessionId === target.sessionId)) return;
    const trigger = origin.current;
    origin.current = null;
    setTarget(undefined);
    if (!dockOpen && sessionId === target.sessionId && trigger?.isConnected && !trigger.closest("[inert]")) {
      trigger.focus({ preventScroll: true });
    }
  }, [target, dockOpen, selected, sessionId]);
  return { openTurn, openWorkspace, target: target?.sessionId === sessionId ? target : undefined };
}

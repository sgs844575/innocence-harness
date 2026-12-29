import { useLayoutEffect, useRef, useState } from "react";
import type { AutomationRunLocation } from "../../../../../shared/automationIpc";
import type { ChatMessage } from "../../../../../shared/ipc";
import { api } from "../../../lib/ipc";
import type { OpenTurnReview } from "../../../state/useTurnReview";
import type { ShellView } from "../../AppShell";
import type { AutomationDestination, AutomationJump } from "../contracts";

interface Navigation {
  activeId: string | null;
  view: ShellView;
  selectSession: (id: string) => void;
  openHistory: () => void;
  ready: boolean;
  messages: ChatMessage[];
  revision: number;
  closeDock: () => void;
  openTurn: OpenTurnReview;
  openReview: () => void;
  reviewActive: boolean;
  turnSequence: number;
}

export function verifiedDestination(jump: AutomationJump, fresh: AutomationRunLocation): AutomationDestination | null {
  const prior = jump.location;
  if (fresh.kind === "unavailable" || fresh.sessionId !== prior.sessionId) return null;
  if (fresh.kind === "task") {
    return prior.kind === "task" && jump.mode === "review"
      && fresh.taskId === prior.taskId && fresh.routeId === prior.routeId ? fresh : null;
  }
  if (prior.kind !== "turn" || fresh.messageId !== prior.messageId) return null;
  if (jump.mode === "review" && fresh.changes !== "files") return null;
  return fresh;
}

/** 跳转跨越会话加载。只有原运行仍指向同一会话与消息或任务路由时，才请求右栏审查。 */
export function useAutomationNavigation(options: Navigation) {
  const { activeId, view, ready, messages, revision, reviewActive, turnSequence } = options;
  const [historyId, setHistoryId] = useState<string>();
  const [request, setRequest] = useState<AutomationJump>();
  const [resolved, setResolved] = useState<{
    request: AutomationJump; revision: number; result: AutomationDestination | null;
  }>();
  const [taskSequence, setTaskSequence] = useState<number>();
  const backRef = useRef<HTMLButtonElement>(null);
  const opened = useRef<AutomationJump | null>(null);
  const jump = view === "chat" && activeId === request?.location.sessionId ? request : undefined;

  useLayoutEffect(() => {
    if (view !== "automation") setHistoryId(undefined);
    if (jump && !reviewActive && taskSequence !== undefined &&
        (document.activeElement === document.body || document.activeElement?.closest("[inert]"))) {
      backRef.current?.focus({ preventScroll: true });
    }
    if (!jump) {
      opened.current = null;
      setRequest(undefined);
      setResolved(undefined);
    }
    if (!jump || !reviewActive || taskSequence !== turnSequence) setTaskSequence(undefined);
  }, [jump, view, reviewActive, taskSequence, turnSequence]);

  useLayoutEffect(() => {
    if (!jump || !ready) return;
    let current = true;
    const finish = (result: AutomationDestination | null) => {
      if (current) setResolved({ request: jump, revision, result });
    };
    async function resolve(run: AutomationJump) {
      try {
        const latest = await api.locateAutomationRun(run.id, run.runId);
        finish(verifiedDestination(run, latest));
      } catch { finish(null); }
    }
    void resolve(jump);
    return () => { current = false; };
  }, [jump, ready, revision]);

  const found = jump && ready && resolved?.request === jump && resolved.revision === revision ? resolved.result : undefined;
  // 只有已投影且唯一的助手消息可以作为滚动和审查目标。旧会话也可能有同名展示编号。
  const target = found?.kind === "turn" && messages.filter((m) =>
    m.id === found.messageId && m.role === "assistant" && !m.streaming).length !== 1 ? null : found;

  function openTask() {
    if (target?.kind !== "task") return;
    backRef.current?.focus({ preventScroll: true });
    setTaskSequence(turnSequence);
    options.openReview();
  }

  useLayoutEffect(() => {
    if (!jump || target === undefined || opened.current === jump || !backRef.current) return;
    opened.current = jump;
    if (!target) backRef.current.focus({ preventScroll: true });
    else if (target.kind === "task") openTask();
    else if (jump.mode === "review") options.openTurn(target.messageId, backRef.current);
  }, [jump, target, options.openTurn, options.openReview]);

  function navigate(next: AutomationJump) {
    setRequest(next);
    setResolved(undefined);
    setTaskSequence(undefined);
    options.closeDock();
    options.selectSession(next.location.sessionId);
  }

  function back() {
    if (!jump) return;
    setHistoryId(jump.id);
    options.closeDock();
    options.openHistory();
  }

  return {
    navigate,
    initialHistoryId: historyId,
    task: taskSequence === turnSequence && reviewActive && target?.kind === "task" ? target : undefined,
    origin: jump ? { backRef, back, target, openTask, focus: jump.mode === "chat", anchor: jump } : undefined,
  };
}

export type AutomationOrigin = NonNullable<ReturnType<typeof useAutomationNavigation>["origin"]>;

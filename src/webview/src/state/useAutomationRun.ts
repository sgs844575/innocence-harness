import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { AutomationDefinition, AutomationRunOnceResult, AutomationTargetPreview } from "../../../shared/automationIpc";
import type { Session } from "../../../shared/ipc";
import { api } from "../lib/ipc";
import { automationTargets, type AutomationTarget } from "./automationTargets";

type Phase = "loading" | "failed" | "ready";
type Targets = { phase: Phase; targets: AutomationTarget[] };

/** 编辑、历史、试运行共用会话与归档信息。已收到广播的通道不可被较早的查询覆盖。 */
function useAutomationTargets(needed: boolean, noProject: string) {
  const [list, setList] = useState<Targets>({ phase: "loading", targets: [] });
  const [attempt, setAttempt] = useState(0);
  const current = useRef(list);
  const serial = useRef(0);
  useEffect(() => {
    if (!needed) return;
    let active = true;
    let sessions: Session[] | undefined;
    let archived: Record<string, boolean> | undefined;
    function update(next: Targets) {
      if (!active) return;
      current.current = next;
      setList(next);
    }
    function publish() {
      if (!active || !sessions || !archived) return;
      const before = new Map(current.current.targets.map((row) => [row.value, row]));
      const targets = automationTargets(sessions, noProject, archived);
      for (const row of targets) {
        const prior = before.get(row.value);
        row.generation = prior && prior.path === row.path && prior.createdAt === row.createdAt
          ? prior.generation : ++serial.current;
      }
      update({ phase: "ready", targets });
    }
    function failed() {
      if (!sessions || !archived) update({ phase: "failed", targets: [] });
    }
    let offSessions: (() => void) | undefined;
    let offSidebar: (() => void) | undefined;
    try {
      offSessions = api.onSessionsChanged?.((rows) => { sessions = rows; publish(); });
      offSidebar = api.onSidebarChanged?.((state) => { archived = state.archived; publish(); });
      void api.listSessions().then((rows) => {
        if (!active || sessions) return;
        sessions = rows;
        publish();
      }).catch(failed);
      if (api.getSidebarState) {
        void api.getSidebarState().then((state) => {
          if (!active || archived) return;
          archived = state.archived;
          publish();
        }).catch(failed);
      } else {
        archived ??= {};
        publish();
      }
    } catch { failed(); }
    return () => { active = false; offSessions?.(); offSidebar?.(); };
  }, [needed, attempt, noProject]);
  const retry = useCallback(() => {
    current.current = { phase: "loading", targets: [] };
    setList(current.current);
    setAttempt((count) => count + 1);
  }, []);
  const sessions = useMemo(() => ({ ...list, retry }), [list, retry]);
  return { sessions, current };
}

export interface AutomationRunState {
  status: AutomationRunOnceResult["status"] | "pending" | "unconfirmed";
  target: AutomationTarget;
  createdAt: number;
  submittedAt: number;
  binding?: string;
  previousRunId?: string;
  previousCount: number;
  disabledAt?: number;
}

// 退出页面不会结束实际运行。仅在等待期间跨页面保留防重信息，完成反馈归正在显示的页面。
const pending = new Map<string, AutomationRunState>();
const listeners = new Set<(id: string, run: AutomationRunState) => void>();

function publish(id: string, run: AutomationRunState) {
  if (run.status === "pending") pending.set(id, run);
  else pending.delete(id);
  listeners.forEach((notify) => notify(id, run));
}

async function execute(item: AutomationDefinition, target: AutomationTarget, destination?: AutomationTargetPreview) {
  const { id, updatedAt, createdAt } = item;
  const request = {
    target, submittedAt: updatedAt, createdAt, binding: item.targetSessionId,
    previousRunId: item.latestRun?.id, previousCount: item.runCount ?? 0,
  };
  publish(id, { ...request, status: "pending" });
  let result: Pick<AutomationRunState, "status" | "disabledAt"> = { status: "unconfirmed" };
  try {
    const reply = await api.runAutomationOnce({
      id, sessionId: target.value, updatedAt, testRun: true, ...(destination && { expectedTarget: destination }),
    });
    if (reply.status === "completed") {
      result = { status: "completed", disabledAt: reply.disabledAt };
    } else if (reply.status === "cancelled" || reply.status === "failed") {
      result = { status: reply.status };
    }
  } catch {
    // 失败与丢失回执均不能证明尚未执行。不猜测计数或展示原始诊断。
  }
  publish(id, { ...request, ...result });
}

export function useAutomationRun(
  needed: boolean, noProject: string, settled?: (id: string, run: AutomationRunState) => void,
) {
  const { sessions, current } = useAutomationTargets(needed, noProject);
  const [runs, setRuns] = useState(() => new Map(pending));
  useLayoutEffect(() => {
    function notify(id: string, run: AutomationRunState) {
      setRuns((previous) => new Map(previous).set(id, run));
      if (run.status !== "pending") settled?.(id, run);
    }
    listeners.add(notify);
    setRuns((previous) => {
      const next = new Map(previous);
      for (const [id, run] of next) if (run.status === "pending" && !pending.has(id)) next.delete(id);
      for (const [id, run] of pending) next.set(id, run);
      return next;
    });
    return () => { listeners.delete(notify); };
  }, [settled]);

  function start(item: AutomationDefinition, target: AutomationTarget, destination?: AutomationTargetPreview) {
    if (pending.has(item.id) || current.current.phase !== "ready" ||
        !current.current.targets.some((row) => row.value === target.value && row.generation === target.generation)) return false;
    if (destination ? destination.sessionId !== target.value || destination.createdAt !== target.createdAt
      : typeof api.getAutomationTarget === "function") return false;
    void execute(item, target, destination);
    return true;
  }

  return { sessions, runs, start };
}

export type AutomationControls = ReturnType<typeof useAutomationRun>;

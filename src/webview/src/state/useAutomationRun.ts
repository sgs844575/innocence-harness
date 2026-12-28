import { useEffect, useMemo, useState } from "react";
import type { AutomationDefinition, AutomationRunOnceResult } from "../../../shared/automationIpc";
import type { Session } from "../../../shared/ipc";
import { api } from "../lib/ipc";
import { automationTargets, type AutomationTarget } from "./automationTargets";

type TargetList = { phase: "loading" | "failed" | "ready"; sessions: Session[] };

/** 本页共用一次读取和订阅。首读与重试都不能覆盖其间收到的更新。 */
function useAutomationTargets(needed: boolean, noProject: string) {
  const [list, setList] = useState<TargetList>({ phase: "loading", sessions: [] });
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (!needed) return;
    let current = true;
    let notified = false;
    const unsubscribe = api.onSessionsChanged?.((sessions) => {
      if (!current) return;
      notified = true;
      setList({ phase: "ready", sessions });
    });
    async function load() {
      try {
        const sessions = await api.listSessions();
        if (current && !notified) setList({ phase: "ready", sessions });
      } catch {
        if (current && !notified) setList({ phase: "failed", sessions: [] });
      }
    }
    void load();
    return () => { current = false; unsubscribe?.(); };
  }, [needed, attempt]);
  const targets = useMemo(() => automationTargets(list.sessions, noProject), [list.sessions, noProject]);
  const retry = () => {
    setList({ phase: "loading", sessions: [] });
    setAttempt((count) => count + 1);
  };
  return { phase: list.phase, targets, retry };
}

interface Run {
  status: AutomationRunOnceResult["status"] | "pending";
  target: AutomationTarget;
  submittedAt: number;
  disabledAt?: number;
}

// 页面切换不会结束宿主执行。跨页面只保留待回执的调用，结束状态由当前页面持有。
const pending = new Map<string, Run>();
const listeners = new Set<(id: string, run: Run) => void>();

function publish(id: string, run: Run) {
  if (run.status === "pending") pending.set(id, run);
  else pending.delete(id);
  listeners.forEach((notify) => notify(id, run));
}

async function start({ id, updatedAt }: AutomationDefinition, target: AutomationTarget) {
  if (pending.has(id)) return;
  const request = { target, submittedAt: updatedAt };
  publish(id, { ...request, status: "pending" });
  let result: AutomationRunOnceResult = { status: "failed" };
  try {
    const reply = await api.runAutomationOnce({ id, sessionId: target.value, updatedAt });
    if (reply.status === "completed") {
      result = { status: "completed", disabledAt: reply.disabledAt };
    } else if (reply.status === "cancelled") {
      result = { status: "cancelled" };
    }
  } catch {
    // 传输失败与运行失败共用安全提示，不把异常详情带入任务列表。
  }
  publish(id, { ...request, ...result });
}

/** 进页即订阅，避免重新读取任务列表期间错过循环任务的自动停用回执。 */
export function useAutomationRun(needed: boolean, noProject: string) {
  const sessions = useAutomationTargets(needed, noProject);
  const [runs, setRuns] = useState(() => new Map<string, Run>());
  useEffect(() => {
    function notify(id: string, run: Run) {
      setRuns((current) => new Map(current).set(id, run));
    }
    listeners.add(notify);
    if (pending.size) setRuns(new Map(pending));
    return () => { listeners.delete(notify); };
  }, []);
  const clear = (id: string) => {
    if (pending.has(id)) return;
    setRuns((current) => {
      const next = new Map(current);
      next.delete(id);
      return next;
    });
  };
  return { sessions, runs, clear, start };
}

export type AutomationControls = ReturnType<typeof useAutomationRun>;

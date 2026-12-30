import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api, hasBridge } from "../lib/ipc";
import { identifyRuns } from "./subagentIdentity";
import { runKey, type SubagentRun, type SubagentRunsState } from "./subagentRuns";

type Pending = { invocationId: string; failed: boolean };

function cancellable(run?: SubagentRun) {
  return !!run?.canCancel && !!run.parentInvocationId && (run.status === "started" || run.status === "running");
}

export function useRunControls(state: SubagentRunsState) {
  const current = useRef(state);
  current.current = state;
  const locks = useRef(new Map<string, Pending>());
  const [published, setPublished] = useState(() => new Map<string, Pending>());
  useEffect(() => {
    for (const [key, receipt] of locks.current) {
      const run = state[key];
      if (!cancellable(run) || run?.parentInvocationId !== receipt.invocationId) locks.current.delete(key);
    }
    if (locks.current.size !== published.size) setPublished(new Map(locks.current));
  }, [state, published]);

  const stop = useCallback(async (target: SubagentRun) => {
    const { childId, parentSessionId, parentInvocationId } = target;
    if (!parentInvocationId || !hasBridge() || !cancellable(target)) return;
    const key = runKey(parentSessionId, childId);
    const now = current.current[key];
    const previous = locks.current.get(key);
    if (!cancellable(now) || now?.parentInvocationId !== parentInvocationId ||
        (previous?.invocationId === parentInvocationId && !previous.failed)) return;
    // 同步锁定单次调用，终态只由宿主事件确认；迟到拒绝不得覆盖续跑或下一次停止。
    const receipt = { invocationId: parentInvocationId, failed: false };
    locks.current.set(key, receipt);
    setPublished(new Map(locks.current));
    try {
      if (await api.cancelSubagent(parentSessionId, childId, parentInvocationId)) return;
    } catch { /* 归入单条运行的失败提示。 */ }
    if (locks.current.get(key) !== receipt || current.current[key]?.parentInvocationId !== parentInvocationId) return;
    locks.current.set(key, { ...receipt, failed: true });
    setPublished(new Map(locks.current));
  }, []);

  const runs = useMemo(() => identifyRuns(Object.values(state).map(run => {
    const receipt = published.get(runKey(run.parentSessionId, run.childId));
    if (!receipt || receipt.invocationId !== run.parentInvocationId || !cancellable(run)) return run;
    return { ...run, stopping: !receipt.failed, cancelFailed: receipt.failed };
  })), [state, published]);
  return { runs, stop };
}

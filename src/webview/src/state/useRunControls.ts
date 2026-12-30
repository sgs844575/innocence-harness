import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api, hasBridge } from "../lib/ipc";
import { identifyRuns } from "./subagentIdentity";
import { runKey, type SubagentRun, type SubagentRunsState } from "./subagentRuns";

type Pending = { invocationId: string; failed: boolean };

function cancellable(run?: SubagentRun) {
  return !!run?.canCancel && !!run.parentInvocationId && (run.status === "started" || run.status === "running");
}

export function useRunControls(state: SubagentRunsState | readonly SubagentRun[]) {
  const current = useRef<SubagentRunsState>({});
  const input = useMemo(() => Array.isArray(state) ? state : Object.values(state), [state]);
  current.current = useMemo(() => Object.fromEntries(input.map(run => [runKey(run.parentSessionId, run.childId), run])), [input]);
  const locks = useRef(new Map<string, Pending>());
  const [published, setPublished] = useState(() => new Map<string, Pending>());
  useEffect(() => {
    for (const [key, receipt] of locks.current) {
      const run = current.current[key];
      if (!cancellable(run) || run?.parentInvocationId !== receipt.invocationId) locks.current.delete(key);
    }
    if (locks.current.size !== published.size) setPublished(new Map(locks.current));
  }, [input, published]);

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

  const values = useMemo(() => input.map(run => {
    const receipt = published.get(runKey(run.parentSessionId, run.childId));
    if (!receipt || receipt.invocationId !== run.parentInvocationId || !cancellable(run)) return run;
    return { ...run, stopping: !receipt.failed, cancelFailed: receipt.failed };
  }), [input, published]);
  const runs = useMemo(() => identifyRuns(values), [values]);
  const read = useCallback((key: string) => {
    const run = runs.find(item => runKey(item.parentSessionId, item.childId) === key);
    if (run) return run;
    return current.current[key];
  }, [runs]);
  return { runs, stop, read };
}

import { useCallback, useEffect, useReducer, useRef } from "react";
import type { LiveSubagent, SubagentHistoryEntry, SubagentLifecycleEvent } from "../../../shared/ipc";
import { api, hasBridge } from "../lib/ipc";
import { hydrateSubagentRuns, initialSubagentRunsState, reduceSubagentRuns, runKey, seedLiveRuns,
  type SubagentRunsState } from "./subagentRuns";

type RunsAction =
  | { event: SubagentLifecycleEvent; at: number }
  | { hydrate: readonly SubagentHistoryEntry[] }
  | { live: readonly LiveSubagent[] };

function update(state: SubagentRunsState, action: RunsAction): SubagentRunsState {
  if ("hydrate" in action) return hydrateSubagentRuns(state, action.hydrate);
  if ("live" in action) return seedLiveRuns(state, action.live);
  const { event, at } = action;
  const key = runKey(event.parentSessionId, event.childId);
  if (!state[key] && event.parentInvocationId && !event.resumed && event.status !== "started") {
    // 重载首帧可能是尚未读取到的运行的增量甚至终态。先保留本次实况，
    // 不授予控制权；活动登记和归档无论以何种顺序返回，都只能补充已有信息。
    state = seedLiveRuns(state, [{
      parentSessionId: event.parentSessionId, childId: event.childId, parentInvocationId: event.parentInvocationId,
      description: event.description, displayName: event.displayName, agentType: event.agentType,
      status: "running", startedAt: 0, canCancel: false,
    }]);
  }
  return reduceSubagentRuns(state, event, at);
}

export function useSubagentRuns(onStarted?: (event: SubagentLifecycleEvent) => void) {
  const [state, dispatch] = useReducer(update, initialSubagentRunsState);
  const callback = useRef(onStarted);
  callback.current = onStarted;
  const hydrate = useCallback((entries: readonly SubagentHistoryEntry[]) => {
    if (entries.length) dispatch({ hydrate: entries });
  }, []);
  useEffect(() => {
    if (!hasBridge() || typeof api.onSubagentLifecycle !== "function") return;
    let active = true;
    const unsubscribe = api.onSubagentLifecycle(event => {
      if (!active) return;
      dispatch({ event, at: Date.now() });
      if (event.status === "started") callback.current?.(event);
    });
    if (typeof api.listLiveSubagents === "function") {
      void api.listLiveSubagents().then(live => {
        if (active && live.length) dispatch({ live });
      }).catch(() => {});
    }
    return () => { active = false; unsubscribe(); };
  }, []);
  return { state, hydrate };
}

import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import type { SubagentHistoryEntry, SubagentLifecycleEvent } from "../../../shared/ipc";
import { api, hasBridge } from "../lib/ipc";
import { createSubagentRunStore, type SubagentRunStore } from "./subagentRunStore";
import type { SubagentRunsState } from "./subagentRuns";

export interface SubagentRunsHandle {
  state: SubagentRunsState;
  store: SubagentRunStore;
  hydrate: (entries: readonly SubagentHistoryEntry[]) => void;
}

/** 独立保留完整状态供调用方读取，结构列表改由 store.subscribe 订阅。 */
export function useSubagentRuns(onStarted?: (event: SubagentLifecycleEvent) => void): SubagentRunsHandle {
  const [store] = useState(() => createSubagentRunStore());
  const state = useSyncExternalStore(store.subscribe, store.getSnapshot);
  const callback = useRef(onStarted);
  callback.current = onStarted;
  const hydrate = useCallback((entries: readonly SubagentHistoryEntry[]) => store.hydrate(entries), [store]);
  useEffect(() => {
    if (!hasBridge() || typeof api.onSubagentLifecycle !== "function") return;
    let active = true;
    const unsubscribe = api.onSubagentLifecycle(event => {
      if (!active) return;
      store.emit(event);
      if (event.status === "started") callback.current?.(event);
    });
    if (typeof api.listLiveSubagents === "function") {
      void api.listLiveSubagents().then(live => {
        if (active && live.length) store.seed(live);
      }).catch(() => {});
    }
    return () => { active = false; unsubscribe(); };
  }, [store]);
  return { state, store, hydrate };
}

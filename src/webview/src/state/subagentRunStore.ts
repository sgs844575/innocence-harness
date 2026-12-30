import type { LiveSubagent, SubagentHistoryEntry, SubagentLifecycleEvent } from "../../../shared/ipc";
import { accumulateSubagentRun } from "./subagentRunAccumulator";
import { identifyRuns } from "./subagentIdentity";
import { hydrateSubagentRuns, runKey, seedLiveRuns, type SubagentRunsState } from "./subagentRuns";

type RunListener = () => void;

/** 结构状态与逐运行内容版本分离：后台增量原地入档，只有被选运行才通知详情。 */
export class SubagentRunStore {
  private state: SubagentRunsState = {};
  private listeners = new Set<RunListener>();
  private runListeners = new Map<string, Set<RunListener>>();
  private versions = new Map<string, number>();

  subscribe = (listener: RunListener) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };

  /** 仅结构变化返回新引用；内容增量通过逐运行版本通知。 */
  getSnapshot = () => this.state;

  subscribeRun = (key: string | null, listener: RunListener) => {
    if (!key) return () => {};
    let listeners = this.runListeners.get(key);
    if (!listeners) {
      listeners = new Set();
      this.runListeners.set(key, listeners);
    }
    listeners.add(listener);
    return () => {
      listeners!.delete(listener);
      if (!listeners!.size && this.runListeners.get(key) === listeners) this.runListeners.delete(key);
    };
  };

  getRunVersion = (key: string) => this.versions.get(key) ?? 0;

  emit = (event: SubagentLifecycleEvent, at = Date.now()) => {
    const key = runKey(event.parentSessionId, event.childId);
    let seeded = false;
    if (!this.state[key] && event.parentInvocationId && !event.resumed && event.status !== "started") {
      seeded = true;
      // 重载首帧可能来自尚未读取的运行；先保留实况，不授予控制权。
      this.state = seedLiveRuns(this.state, [{
        parentSessionId: event.parentSessionId, childId: event.childId, parentInvocationId: event.parentInvocationId,
        description: event.description, displayName: event.displayName, agentType: event.agentType,
        status: "running", startedAt: 0, canCancel: false,
      }]);
    }
    const result = accumulateSubagentRun(this.state, event, at);
    this.state = result.state;
    if (!result.changed && !seeded) return;
    this.versions.set(key, (this.versions.get(key) ?? 0) + 1);
    if (result.structural || seeded) {
      this.state = this.identify(this.state);
      for (const listener of this.listeners) listener();
    }
    for (const listener of this.runListeners.get(key) ?? []) listener();
  };

  hydrate = (entries: readonly SubagentHistoryEntry[]) => {
    if (!entries.length) return;
    const next = hydrateSubagentRuns(this.state, entries);
    if (next === this.state) return;
    this.state = this.identify(next);
    for (const key of Object.keys(this.state)) this.versions.set(key, (this.versions.get(key) ?? 0) + 1);
    this.publish();
  };

  seed = (live: readonly LiveSubagent[]) => {
    if (!live.length) return;
    const next = seedLiveRuns(this.state, live);
    if (next === this.state) return;
    this.state = this.identify(next);
    for (const key of Object.keys(this.state)) this.versions.set(key, (this.versions.get(key) ?? 0) + 1);
    this.publish();
  };

  private identify(state: SubagentRunsState) {
    const next = { ...state };
    for (const run of identifyRuns(Object.values(state))) next[runKey(run.parentSessionId, run.childId)] = run;
    return next;
  }

  private publish() {
    for (const listeners of this.runListeners.values()) {
      for (const listener of listeners) listener();
    }
    for (const listener of this.listeners) listener();
  }
}

export function createSubagentRunStore() {
  return new SubagentRunStore();
}

import { expect, it, vi } from "vitest";
import type { LiveSubagent, SubagentHistoryEntry, SubagentLifecycleEvent } from "../../../shared/ipc";
import { SubagentRunStore } from "./subagentRunStore";
import { runKey } from "./subagentRuns";

const start: SubagentLifecycleEvent = {
  childId: "child", parentSessionId: "one", parentInvocationId: "call", description: "Summary",
  displayName: "Chosen", agentType: "explore", status: "started", canCancel: true,
};
const running = (patch: Partial<SubagentLifecycleEvent> = {}): SubagentLifecycleEvent =>
  ({ ...start, status: "running", phase: "running", ...patch });

function seeded(...owners: string[]) {
  const store = new SubagentRunStore();
  for (const parentSessionId of owners) {
    store.emit({ ...start, parentSessionId });
    store.emit(running({ parentSessionId }));
  }
  return store;
}

it("后台正文增量保持结构快照，只通知该运行", () => {
  const store = seeded("one", "two");
  const key = runKey("two", "child");
  const structure = vi.fn();
  const selected = vi.fn();
  const other = vi.fn();
  const unsubscribeStructure = store.subscribe(structure);
  const unsubscribeSelected = store.subscribeRun(runKey("one", "child"), selected);
  const unsubscribeOther = store.subscribeRun(key, other);
  const snapshot = store.getSnapshot();
  const version = store.getRunVersion(key);
  const timeline = store.getSnapshot()[key]!.entries;

  store.emit(running({ parentSessionId: "two", delta: "Tail" }));

  expect(store.getSnapshot()).toBe(snapshot);
  expect(store.getSnapshot()[key]!.text).toBe("Tail");
  expect(store.getSnapshot()[key]!.entries).toBe(timeline);
  expect(store.getRunVersion(key)).toBe(version + 1);
  expect(structure).not.toHaveBeenCalled();
  expect(selected).not.toHaveBeenCalled();
  expect(other).toHaveBeenCalledOnce();
  unsubscribeStructure();
  unsubscribeSelected();
  unsubscribeOther();
});

it("结构与身份变化发布新快照，重复实况不重复通知", () => {
  const store = seeded("one");
  const structure = vi.fn();
  const selected = vi.fn();
  const unsubscribeStructure = store.subscribe(structure);
  const unsubscribeSelected = store.subscribeRun(runKey("one", "child"), selected);
  const before = store.getSnapshot();
  const version = store.getRunVersion(runKey("one", "child"));

  store.emit(running({ displayName: "Chosen", canCancel: true }));
  expect(structure).not.toHaveBeenCalled();
  expect(selected).not.toHaveBeenCalled();
  expect(store.getRunVersion(runKey("one", "child"))).toBe(version);

  store.emit(running({ status: "completed", final: "Done" }));
  expect(structure).toHaveBeenCalledOnce();
  expect(selected).toHaveBeenCalledOnce();
  expect(store.getSnapshot()).not.toBe(before);
  expect(store.getSnapshot()[runKey("one", "child")]).toMatchObject({ status: "completed", final: "Done" });

  store.emit(running({ delta: "Stale" }));
  expect(structure).toHaveBeenCalledOnce();
  expect(selected).toHaveBeenCalledOnce();
  unsubscribeStructure();
  unsubscribeSelected();
});

it("历史与存活列表只在实际改变状态时发布，订阅退订后不再收到通知", () => {
  const store = new SubagentRunStore();
  const structure = vi.fn();
  const selected = vi.fn();
  const unsubscribeStructure = store.subscribe(structure);
  const unsubscribeSelected = store.subscribeRun(runKey("one", "child"), selected);
  const live: LiveSubagent = {
    parentSessionId: "one", childId: "child", parentInvocationId: "call", description: "Summary",
    startedAt: 1, status: "running", canCancel: true,
  };

  store.seed([live]);
  expect(structure).toHaveBeenCalledOnce();
  expect(selected).toHaveBeenCalledOnce();
  expect(store.getSnapshot()[runKey("one", "child")]?.partial).toBe(true);
  const history: SubagentHistoryEntry[] = [{ at: 1, event: start }, { at: 2, event: running() }];
  store.hydrate(history);
  const snapshot = store.getSnapshot();
  const version = store.getRunVersion(runKey("one", "child"));
  store.hydrate(history);
  store.seed([live]);
  store.hydrate([]);
  expect(store.getSnapshot()).toBe(snapshot);
  expect(store.getRunVersion(runKey("one", "child"))).toBe(version);
  expect(structure).toHaveBeenCalledTimes(2);
  expect(selected).toHaveBeenCalledTimes(2);

  unsubscribeStructure();
  unsubscribeSelected();
  store.emit(running({ status: "completed", final: "Done" }), 3);
  expect(structure).toHaveBeenCalledTimes(2);
  expect(selected).toHaveBeenCalledTimes(2);
});

it("重载首帧预播种即使没有正文片段也发布运行登记", () => {
  const store = new SubagentRunStore();
  const structure = vi.fn();
  const unsubscribe = store.subscribe(structure);

  store.emit(running(), 1);

  expect(structure).toHaveBeenCalledOnce();
  expect(store.getSnapshot()[runKey("one", "child")]).toMatchObject({
    parentSessionId: "one", childId: "child", status: "running", partial: true,
  });
  unsubscribe();
});

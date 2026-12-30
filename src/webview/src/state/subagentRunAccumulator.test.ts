import { expect, it } from "vitest";
import type { SubagentLifecycleEvent } from "../../../shared/ipc";
import { accumulateSubagentRun } from "./subagentRunAccumulator";
import { initialSubagentRunsState, reduceSubagentRuns, runKey, type SubagentRunEntry } from "./subagentRuns";

const start: SubagentLifecycleEvent = {
  childId: "child", parentSessionId: "one", parentInvocationId: "call", description: "Summary",
  status: "started", canCancel: true,
};
const running = (patch: Partial<SubagentLifecycleEvent> = {}): SubagentLifecycleEvent =>
  ({ ...start, status: "running", phase: "running", ...patch });

it("正文增量原地累积并保留时间线引用，分段事件才更换数组", () => {
  let state = reduceSubagentRuns(initialSubagentRunsState, start, 1);
  state = reduceSubagentRuns(state, running(), 2);
  const before = state[runKey("one", "child")]!;
  const entries = before.entries;

  const delta = accumulateSubagentRun(state, running({ delta: "Tail" }), 3);
  expect(delta).toMatchObject({ changed: true, structural: false });
  expect(delta.state).toBe(state);
  expect(delta.state[runKey("one", "child")]!.text).toBe("Tail");
  expect(delta.state[runKey("one", "child")]!.entries).toBe(entries);

  const thinking = accumulateSubagentRun(delta.state, running({ thinkingDelta: "Think" }), 4);
  expect(thinking.state).toBe(delta.state);
  expect(thinking.state[runKey("one", "child")]!.entries).not.toBe(entries);
  expect(entries).toEqual([]);
});

it("闭合正文替换未闭合尾部，迟到增量和陌生运行不改写状态", () => {
  let state = reduceSubagentRuns(initialSubagentRunsState, start, 1);
  state = reduceSubagentRuns(state, running({ delta: "Read" }), 2);
  state = accumulateSubagentRun(state, running({ delta: "Tail" }), 3).state;
  const closed = accumulateSubagentRun(state, running({ textSegment: "ReadTail" }), 4);
  expect(closed.state[runKey("one", "child")]).toMatchObject({ text: "ReadTail", closedTextLength: 8 });

  const completed = accumulateSubagentRun(closed.state, running({ status: "completed", final: "ReadTail" }), 5);
  const late = accumulateSubagentRun(completed.state, running({ delta: "Stale" }), 6);
  expect(late.state).toBe(completed.state);
  expect(late.changed).toBe(false);
  expect(late.state[runKey("one", "child")]!.text).toBe("ReadTail");

  const ghost = accumulateSubagentRun(initialSubagentRunsState, running({ parentSessionId: "other", delta: "Ghost" }), 7);
  expect(ghost.state).toBe(initialSubagentRunsState);
  expect(ghost.changed).toBe(false);
});

it("实况思考闭合只替换当前段，历史回放保持旧条目不可变", () => {
  let state = reduceSubagentRuns(initialSubagentRunsState, start, 1);
  state = reduceSubagentRuns(state, running({ thinkingDelta: "Think" }), 2);
  const prior = state[runKey("one", "child")]!;
  const priorEntries: readonly SubagentRunEntry[] = prior.entries;
  const closed = accumulateSubagentRun(state, running({ thinkingSegment: "Think fully" }), 3);
  expect(closed.state[runKey("one", "child")]!.entries).toEqual([{ kind: "thinking", text: "Think fully" }]);
  expect(priorEntries).toEqual([{ kind: "thinking", text: "Think" }]);

  let replayState = reduceSubagentRuns(initialSubagentRunsState, start, 1);
  replayState = reduceSubagentRuns(replayState, running({ thinkingDelta: "Think" }), 2);
  const replayed = reduceSubagentRuns(replayState, running({ thinkingSegment: "Think fully" }), 3);
  expect(replayed[runKey("one", "child")]!.entries).toEqual([{ kind: "thinking", text: "Think fully" }]);
  expect(replayState[runKey("one", "child")]!.entries).toEqual([{ kind: "thinking", text: "Think" }]);
});

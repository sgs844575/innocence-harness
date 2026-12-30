import { describe, expect, it } from "vitest";
import type { SubagentLifecycleEvent } from "../../../shared/ipc";
import { accumulateSubagentRun } from "./subagentRunAccumulator";
import { initialSubagentRunsState, reduceSubagentRuns, runKey, type SubagentRunsState } from "./subagentRuns";

// 独立验收 oracle：实况原地累积（accumulateSubagentRun，复用 entries 数组）与
// 纯归约（reduceSubagentRuns，每次克隆）在最终内容、时间线条目顺序、闭合长度、
// 思考开合、终态/续跑/迟到增量语义上必须逐字段一致（B5-3 不减内容、B5-4 回放
// 逐项一致）。两条路径喂同一事件序列，比对每个运行快照。

const start: SubagentLifecycleEvent = {
  childId: "child", parentSessionId: "one", parentInvocationId: "call", description: "Summary",
  displayName: "Chosen", agentType: "explore", status: "started", canCancel: true, prompt: "go",
};
const running = (patch: Partial<SubagentLifecycleEvent> = {}): SubagentLifecycleEvent =>
  ({ ...start, status: "running", phase: "running", ...patch });

const key = runKey("one", "child");

/** 内容签名：忽略引用差异，逐字段比对运行记录。 */
function signature(state: SubagentRunsState) {
  const run = state[key];
  if (!run) return null;
  return {
    text: run.text, closedTextLength: run.closedTextLength ?? 0, thinkingOpen: run.thinkingOpen ?? false,
    status: run.status, phase: run.phase ?? null, final: run.final ?? null, error: run.error ?? null,
    resumed: run.resumed ?? false, endedAt: run.endedAt ?? null, canCancel: run.canCancel ?? false,
    entries: run.entries,
  };
}

function both(events: SubagentLifecycleEvent[]) {
  let live = initialSubagentRunsState;
  let pure = initialSubagentRunsState;
  for (const [i, event] of events.entries()) {
    live = accumulateSubagentRun(live, event, i + 1).state;
    pure = reduceSubagentRuns(pure, event, i + 1);
    expect(signature(live)).toEqual(signature(pure));
  }
  return { live, pure };
}

describe("子代理实况累积与纯归约的内容等价", () => {
  it("思考/正文/工具交错序列每一步内容一致", () => {
    both([
      start,
      running({ thinkingDelta: "Think" }),
      running({ thinkingDelta: " more" }),
      running({ thinkingSegment: "Think more" }),
      running({ delta: "Read" }),
      running({ textSegment: "Read" }),
      running({ tool: { name: "Read", phase: "call", invocationId: "r1", args: { path: "a.ts" } } }),
      running({ delta: "Tail" }),
      running({ tool: { name: "Read", phase: "result", invocationId: "r1", result: "ok" } }),
      running({ thinkingDelta: "Again" }),
      running({ textSegment: "Tail closed" }),
      running({ delta: " open" }),
    ]);
  });

  it("终态、迟到增量与续跑后内容一致", () => {
    const { live } = both([
      start,
      running({ delta: "Body" }),
      running({ status: "completed", final: "Body" }),
      running({ delta: "Stale" }),
      running({ resumed: true, prompt: "Next", parentInvocationId: "call2" }),
      running({ delta: "More", parentInvocationId: "call2" }),
      running({ status: "failed", error: "boom", parentInvocationId: "call2" }),
    ]);
    const run = live[key]!;
    expect(run.text).toBe("BodyMore");
    expect(run.status).toBe("failed");
    expect(run.error).toBe("boom");
    expect(run.entries.some(e => e.kind === "prompt" && e.text === "Next")).toBe(true);
  });

  it("重载首帧从段落中间开始：闭合段替换未闭合尾部，两路径一致", () => {
    both([
      running({ delta: "partial tail" }),
      running({ textSegment: "full segment" }),
      running({ thinkingDelta: "mid" }),
      running({ thinkingSegment: "whole thought" }),
    ]);
  });

  it("连续 300 个正文增量复用 entries 引用，最终内容与纯归约一致", () => {
    const events: SubagentLifecycleEvent[] = [start, running()];
    for (let i = 0; i < 300; i++) events.push(running({ delta: "x" }));
    const { live, pure } = both(events);
    expect(live[key]!.text).toBe("x".repeat(300));
    expect(live[key]!.text).toBe(pure[key]!.text);
    // 纯正文增量不更换 entries 引用（性能契约）。
    expect(live[key]!.entries).toEqual(pure[key]!.entries);
  });

  it("乱序回执与多工具调用保持条目顺序一致", () => {
    both([
      start,
      running({ tool: { name: "Read", phase: "call", invocationId: "a", args: {} } }),
      running({ tool: { name: "Bash", phase: "call", invocationId: "b", args: {} } }),
      running({ tool: { name: "Read", phase: "result", invocationId: "a", result: "ra" } }),
      running({ delta: "between" }),
      running({ tool: { name: "Bash", phase: "result", invocationId: "b", result: "rb" } }),
      running({ textSegment: "between" }),
    ]);
  });
});
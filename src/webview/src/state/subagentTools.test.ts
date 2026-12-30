import { describe, expect, it } from "vitest";
import {
  pairedRunTools, reduceSubagentRuns, runConversationChunks, runKey,
  type SubagentRunEntry, type SubagentRunTool,
} from "./subagentRuns";

const call = (at: number, invocationId?: string): SubagentRunTool =>
  ({ name: "Read", phase: "call", at, invocationId, args: { path: "same.md" } });
const receipt = (at: number, invocationId?: string): SubagentRunTool => ({
  name: "Read", phase: "result", at, invocationId, result: "result-" + at,
  precheck: { decision: "ask", fallback: "undecided", reason: "approval-" + at }, permissionSource: "allowOnce",
});
const tool = (tool: SubagentRunTool): SubagentRunEntry => ({ kind: "tool", tool });
const rows = (entries: SubagentRunEntry[]) => runConversationChunks(entries)
  .flatMap(chunk => chunk.kind === "tools" ? pairedRunTools(chunk.tools) : []);

describe("子轨迹证据关联", () => {
  it("无编号且同名并行时逐条保留孤立结果，整批返回后允许后续唯一的一次对应", () => {
    const tools = [call(1), call(2), receipt(3), receipt(4), call(5), receipt(6)];
    const result = pairedRunTools(tools);
    expect(result.map(row => [row.at, row.done, row.result])).toEqual([
      [1, false, undefined], [2, false, undefined], [3, true, "result-3"], [4, true, "result-4"], [5, true, "result-6"],
    ]);
    expect(result.every(row => !row.precheck && !row.permissionSource)).toBe(true);
  });

  it("编号复用或重复回执撤销整段内的已配对证据，不按传入对象引用合并", () => {
    const a = call(1, "a");
    const b = receipt(2, "a");
    expect(pairedRunTools([a, b, a, b]).map(row => [row.done, row.result, row.precheck])).toEqual([
      [false, undefined, undefined], [true, "result-2", undefined], [false, undefined, undefined], [true, "result-2", undefined],
    ]);
    expect(pairedRunTools([a, b, receipt(3, "a")]).map(row => row.result))
      .toEqual([undefined, "result-2", "result-3"]);
    expect(b.precheck?.reason).toBe("approval-2");
  });

  it.each([undefined, "a"])("正文分段不能让冲突的编号 %s 在缩小的范围内重新对应", id => {
    const result = rows([
      tool(call(1, id)), { kind: "text", text: "Between" }, tool(call(2, id)), tool(receipt(3, id)),
    ]);
    expect(result.map(row => [row.at, row.done, row.result])).toEqual([
      [1, false, undefined], [2, false, undefined], [3, true, "result-3"],
    ]);
    expect(result.every(row => !row.precheck && !row.permissionSource)).toBe(true);
  });

  it("同参回执跨正文反序到达仍在原调用位置显示，保留空结果与明确取消", () => {
    const result = rows([
      tool(call(1, "a")), { kind: "text", text: "Between" }, tool(call(2, "b")), tool(receipt(3, "b")),
      tool({ ...receipt(4, "a"), result: "", outcome: "aborted", isError: true }),
    ]);
    expect(result).toMatchObject([
      { invocationId: "a", result: "", outcome: "aborted", precheck: { reason: "approval-4" } },
      { invocationId: "b", result: "result-3", precheck: { reason: "approval-3" } },
    ]);
  });

  it("空提示续跑独立分区，即使旧调用的同名同号结果出现在新轨迹也不跨界归位", () => {
    const base = { childId: "child", parentSessionId: "parent", description: "" };
    let state = reduceSubagentRuns({}, { ...base, status: "started" }, 0);
    state = reduceSubagentRuns(state, { ...base, status: "running", tool: call(1, "x") }, 1);
    state = reduceSubagentRuns(state, { ...base, status: "completed" }, 2);
    state = reduceSubagentRuns(state, { ...base, status: "running", resumed: true }, 3);
    state = reduceSubagentRuns(state, { ...base, status: "running", tool: receipt(4, "x") }, 4);
    const result = rows(state[runKey("parent", "child")]!.entries);
    expect(result.map(row => [row.at, row.done, row.result])).toEqual([
      [1, false, undefined], [4, true, "result-4"],
    ]);
    expect(result.every(row => !row.precheck && !row.permissionSource)).toBe(true);
  });
});

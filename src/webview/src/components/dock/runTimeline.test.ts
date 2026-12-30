import { expect, it } from "vitest";
import type { SubagentLifecycleEvent } from "../../../../shared/ipc";
import {
  hydrateSubagentRuns, runKey, type SubagentRun, type SubagentRunEntry, type SubagentRunTool,
} from "../../state/subagentRuns";
import { groupToolRows, type StreamDisplayOptions } from "../chat/toolGrouping";
import { runTimeline } from "./runTimeline";

const grouping = { explore: true, changes: true, terminal: true, repeated: true };
const stream: StreamDisplayOptions = { grouping, showThinking: false, showTodos: false };
const run = (entries: SubagentRunEntry[]): SubagentRun => ({
  childId: "child", parentSessionId: "owner", description: "", text: "", status: "running", startedAt: 1, entries,
});
const call = (invocationId?: string, name = "Read"): SubagentRunEntry => ({
  kind: "tool", tool: { phase: "call", at: 1, name, invocationId, args: { path: "same.md", command: "ls" } },
});
const result = (invocationId?: string, overrides: Partial<SubagentRunTool> = {}): SubagentRunEntry => ({
  kind: "tool", tool: { phase: "result", at: 2, name: "Read", invocationId, result: "done", ...overrides },
});
const groups = (entries: SubagentRunEntry[], options = stream) =>
  runTimeline(run(entries), options).segments.flatMap(segment => segment.kind === "tools"
    ? groupToolRows(segment.rows, options.grouping).map(item => item.kind === "row" ? item.row.toolName : item.category)
    : [segment.text]);

it("四类连续调用沿用主轨迹的分组，独立开关和扩展真实身份有效", () => {
  const tools = ["Read", "Grep", "Glob", "Read", "Grep", "Glob", "Write", "Edit", "Write",
    "Bash", "Shell", "Bash", "Terminal", "custom__read", "custom__read"];
  const entries = tools.map((name, index) => call(String(index), name));
  const tail = call("x", "other__read");
  expect(groups([...entries, tail])).toEqual(["explore", "changes", "terminal", "repeated", "other__read"]);
  expect(groups(entries, { ...stream, grouping: { ...grouping, repeated: false } }))
    .toEqual(["explore", "changes", "terminal", "custom__read", "custom__read"]);
});

it("仅隐藏不可见片段，保留每次提示的首个有效思考、正文内部空白与隐藏待办边界", () => {
  const entries: SubagentRunEntry[] = [
    call("a"), { kind: "thinking", text: " " }, { kind: "thinking", text: "first" },
    call("b"), { kind: "text", text: "  " }, { kind: "thinking", text: "hidden" }, call("c"),
    call("d", "TodoWrite"), call("e"), { kind: "text", text: "A" },
    { kind: "text", text: " " }, { kind: "text", text: "B" }, call("f"), { kind: "prompt", text: "" },
    call("g"), { kind: "thinking", text: "new" }, call("h"), { kind: "thinking", text: "hidden" }, call("i"),
  ];
  expect(groups(entries)).toEqual(["Read", "first", "explore", "Read", "A B", "Read", "Read", "new", "explore"]);
  expect(groups(entries, { ...stream, showThinking: true, showTodos: true }))
    .toEqual(["Read", "first", "Read", "hidden", "Read", "TodoWrite", "Read", "A B", "Read", "Read", "new", "Read", "hidden", "Read"]);
  expect(groups([call("t", "TodoWrite"), { kind: "text", text: "\n" }])).toEqual([]);
});

it("待审批的实时调用、独立任务、提问与计划分别打断相邻操作，旧轮同号不继承审批", () => {
  const entries: SubagentRunEntry[] = [
    call("before"), call("x"), { kind: "prompt", text: "Continue" },
    call("a"), call("x"), call("b"), call("task", "Task"), call("c"), call("ask", "ask_user"), call("d"),
    call("plan", "plan_submit"), call("e"), call("f"),
  ];
  const options = { ...stream, pendingInvocations: new Set(["x"]) };
  expect(groups(entries, options)).toEqual([
    "explore", "Continue", "Read", "Read", "Read", "Task", "Read", "ask_user", "Read", "plan_submit", "explore",
  ]);
  const { rows } = runTimeline(run(entries), options);
  expect(rows[1]).toMatchObject({ running: false, waiting: true });
  expect(rows[3]?.standalone).toBe(true);
  expect(rows[4]?.running).toBe(true);
  expect(new Set(rows.map(row => row.rowKey)).size).toBe(rows.length);
});

it("编号、旧条目、独立结果及不同运行的定位键互不串用，追加与先后返回不改变定位", () => {
  const entries = [call("a"), call("b"), call(), result(), call(), result(), result("orphan")];
  const first = runTimeline(run(entries)).rows;
  const next = runTimeline(run([...entries, result("b"), call("c"), result("a")])).rows;
  const keys = first.map(row => row.rowKey);
  expect(keys.every(Boolean)).toBe(true);
  expect(new Set(keys).size).toBe(first.length);
  expect(next.slice(0, first.length).map(row => row.rowKey)).toEqual(keys);
  expect(next[4]).toMatchObject({ standalone: true, resultText: "done" });
  for (const other of [{ childId: "other" }, { parentSessionId: "other" }]) {
    expect(runTimeline({ ...run(entries), ...other }).rows.some(row => keys.includes(row.rowKey))).toBe(false);
  }
});

it("仅明确中止算取消，归档无回执或重复编号只等待，独立结果保留原文", () => {
  const entries = [
    call("a"), result("a", { result: "cancelled", isError: true }),
    call("b"), result("b", { outcome: "aborted", isError: true }),
    call("c"), call("c"), result("c", { result: "late" }), call("d"),
  ];
  const { rows } = runTimeline(run(entries));
  expect(rows[0]?.cancelled).toBeUndefined();
  expect(rows[1]?.cancelled).toBe(true);
  expect(rows.slice(2, 4).every(row => !row.running && row.waiting)).toBe(true);
  expect(rows[4]).toMatchObject({ standalone: true, resultText: "late" });
  expect(rows[5]?.running).toBe(true);
  expect(runTimeline({ ...run(entries), status: "cancelled" }).rows[5]).toMatchObject({ waiting: true, running: false });
});

it("回放不信任实时审批，编号、结果、取消状态和预览仍回到原归属", () => {
  const start: SubagentLifecycleEvent = { parentSessionId: "s", childId: "c", status: "started", description: "" };
  const previewRef = { key: "sha256:" + "2".repeat(64), mediaType: "image/png", byteLength: 40 };
  const entries = [
    call("a"), call("b"),
    result("b", { previewRef, precheck: { decision: "ask", fallback: "error" }, permissionSource: "denied" }),
    result("a", { outcome: "aborted", isError: true }),
  ];
  const history = [{ at: 0, event: start }, ...entries.map((entry, i) => ({
    at: i + 1, event: { ...start, status: "running" as const, tool: entry.kind === "tool" ? entry.tool : undefined },
  }))];
  const loaded = hydrateSubagentRuns({}, history)[runKey("s", "c")]!;
  const live = runTimeline({ ...run(entries), parentSessionId: "s", childId: "c" });
  const replay = runTimeline(loaded);
  expect(live.rows[1]?.precheck?.decision).toBe("ask");
  expect(replay.rows.map(row => row.rowKey)).toEqual(live.rows.map(row => row.rowKey));
  expect(replay.rows[0]?.cancelled).toBe(true);
  expect(replay.rows[1]?.previewRef).toEqual(previewRef);
  expect(replay.rows[1]?.precheck).toBeUndefined();
  expect(replay.rows[1]?.permissionSource).toBeUndefined();
});

import { expect, it } from "vitest";
import type { SubagentLifecycleEvent } from "../../../shared/ipc";
import { runName, runNumber, runStatus, runSummary, identifyRuns } from "./subagentIdentity";
import { seedLiveRuns, hydrateSubagentRuns, reduceSubagentRuns, runByInvocation, runForTaskRow, runsForSession } from "./subagentRuns";

const start: SubagentLifecycleEvent = {
  childId: "run0x1234", parentSessionId: "first", parentInvocationId: "original", status: "started",
  description: "Find the issue", agentType: "explore", displayName: "Chosen", prompt: "Private", canCancel: true,
};
const t = (key: string) => key;
const next = { ...start, parentSessionId: "next" };

it("跨会话同名同号独立，短号足以区分且顺序无关", () => {
  let state = reduceSubagentRuns({}, start, 1);
  state = reduceSubagentRuns(state, next, 2);
  state = reduceSubagentRuns(state, { ...start, childId: "runa1234", parentInvocationId: "actor" }, 3);
  expect(Object.keys(state)).toHaveLength(3);
  const values = identifyRuns(Object.values(state));
  const refs = values.map(runNumber);
  expect(new Set(refs).size).toBe(3);
  expect(refs.every(ref => /^#[0-9A-Z]{5,}$/.test(ref))).toBe(true);
  expect(identifyRuns(Object.values(state).reverse()).map(runNumber).reverse()).toEqual(refs);
  expect(runByInvocation(state, "next", "original")?.startedAt).toBe(2);
  expect(runByInvocation(state, "first", "original")?.startedAt).toBe(1);
  expect(runForTaskRow(state, "next", { title: next.description })).toBeUndefined();
  const ambiguous = reduceSubagentRuns(state, { ...start, childId: "other" });
  expect(runByInvocation(ambiguous, "first", "original")).toBeUndefined();
});

it("真实名称与摘要独立，缺名回退只采用已有类型或通称", () => {
  const [run] = runsForSession(reduceSubagentRuns({}, start), "first");
  expect(runName(run!, t)).toBe("Chosen");
  expect(runNumber(run!)).toBe("#1234");
  expect(runName({ ...run!, displayName: " " }, t)).toBe("explore");
  expect(runName({ ...run!, displayName: undefined, agentType: undefined }, t)).toBe("subagent.agent");
  expect(runSummary({ ...run!, description: "" })).toBe("");
  expect(runStatus(run!, t)).toBe("subagent.progress");
});

it("续跑保留原来的名称和两个任务入口，迟到终态和重复重开均无效", () => {
  const reopen = { ...start, displayName: "Changed", parentInvocationId: "resumed",
    status: "running" as const, resumed: true as const, phase: "queued" as const, prompt: "Continue" };
  const done = { ...start, status: "completed" as const };
  let state = reduceSubagentRuns({}, start, 1);
  state = reduceSubagentRuns(state, done, 2);
  state = reduceSubagentRuns(state, reopen, 3);
  expect(reduceSubagentRuns(state, done)).toBe(state);
  expect(reduceSubagentRuns(state, { ...done, parentInvocationId: undefined })).toBe(state);
  const run = runByInvocation(state, "first", "original")!;
  expect(run).toBe(runByInvocation(state, "first", "resumed"));
  expect(runName(run, t)).toBe("Chosen");
  expect(runStatus(run, t)).toBe("subagent.queued");
  state = reduceSubagentRuns(state, { ...done, parentInvocationId: "resumed" });
  expect(reduceSubagentRuns(state, reopen)).toBe(state);
});

it("旧档不能自授控制权，重载时以宿主当前确认的最后调用为准", () => {
  const entries = [{ event: start, at: 10 }, { event: { ...start, status: "running" as const }, at: 20 }];
  const prior = runsForSession(hydrateSubagentRuns({}, entries), "first")[0]!;
  expect(prior.canCancel).toBeFalsy();
  expect(prior.status).toBe("cancelled");
  const latest = [...entries, { event: { ...start, status: "running" as const }, at: 30, live: true as const, canCancel: true }];
  const run = runsForSession(hydrateSubagentRuns({}, latest), "first")[0]!;
  expect(run.status).toBe("running");
  expect(run.canCancel).toBe(true);
});

it("新增加的碰撞项不会把已有短号指向其他运行", () => {
  const [item] = runsForSession(reduceSubagentRuns({}, start), "first");
  const group = ["first", "second"].map(parentSessionId => ({ ...item!, parentSessionId }));
  const before = identifyRuns(group).map(runNumber);
  const after = identifyRuns([...group, { ...item!, parentSessionId: "additional" }]).map(runNumber);
  expect(after.slice(0, 2)).toEqual(before);
});

it("续跑摘要取当前调用，任务指令不替代摘要", () => {
  const prior = reduceSubagentRuns(reduceSubagentRuns({}, start), { ...start, status: "completed" });
  const next = reduceSubagentRuns(prior, {
    ...start, status: "running", resumed: true, parentInvocationId: "new", description: "Review the change",
  });
  expect(runsForSession(next, "first")[0]?.description).toBe("Review the change");
});

it("重载后先收到实况工具结果，再收到含同一结果的历史，保留旧段、工具实况与未闭合尾部", () => {
  const seeded = seedLiveRuns({}, [{ ...start, status: "running", canCancel: true, startedAt: 10 }]);
  const call = { ...start, status: "running" as const, tool: { name: "Read", phase: "call" as const, invocationId: "r" } };
  const result = { ...start, status: "running" as const, recordId: "latest",
    tool: { name: "Read", phase: "result" as const, invocationId: "r", result: "value", permissionSource: "allowOnce" as const } };
  let state = reduceSubagentRuns(seeded, result, 40);
  state = reduceSubagentRuns(state, { ...start, status: "running", delta: "next" }, 50);
  const entries = [{ event: start, at: 10 }, { event: { ...start, status: "running" as const, textSegment: "earlier" }, at: 20 },
    { event: call, at: 30 }, { event: result, at: 40, live: true as const, canCancel: true }];
  state = hydrateSubagentRuns(state, entries);
  const run = runsForSession(state, "first")[0]!;
  expect(run.entries).toMatchObject([
    { kind: "text", text: "earlier" }, { kind: "tool", tool: { phase: "call" } },
    { kind: "tool", tool: { phase: "result", permissionSource: "allowOnce" } },
  ]);
  expect(run.text.slice(run.closedTextLength ?? 0)).toBe("next");
  expect(hydrateSubagentRuns(state, entries)).toBe(state);
});

it("续跑先于历史抵达时，首段与本次指令各只出现一次", () => {
  const reopen = { ...start, parentInvocationId: "second", status: "running" as const, resumed: true as const,
    prompt: "Second prompt", description: "Continued", recordId: "boundary" };
  const state = hydrateSubagentRuns(reduceSubagentRuns({}, reopen, 4), [
    { event: start, at: 1 }, { event: { ...start, status: "running", textSegment: "A" }, at: 2 },
    { event: { ...start, status: "completed" }, at: 3 }, { event: reopen, at: 4, live: true },
  ]);
  const run = runsForSession(state, "first")[0]!;
  expect(run.entries).toEqual([{ kind: "text", text: "A" }, { kind: "prompt", text: "Second prompt" }]);
  expect(run.description).toBe("Continued");
  expect(runByInvocation(state, "first", "original")).toBe(run);
});

it("实况与旧档的摘要不得包含规整后的完整指令", () => {
  const event = { ...start, description: "Check: original\nprivate text.", prompt: "original private text." };
  expect(runsForSession(reduceSubagentRuns({}, event), "first")[0]?.description).toBe("");
  expect(runsForSession(hydrateSubagentRuns({}, [{ event, at: 1 }]), "first")[0]?.description).toBe("");
});

it("极相似的运行编号补入另一历史记录后，原显示号不能转给另一运行", () => {
  const [run] = runsForSession(reduceSubagentRuns({}, start), "first");
  const items = ["B", "C", "A"].map(letter => ({ ...run!, childId: "child_" + letter + "12345678_1" }));
  const before = identifyRuns(items.slice(0, 2)).map(runNumber);
  const after = identifyRuns(items).map(runNumber);
  expect(new Set(after).size).toBe(3);
  expect(after.slice(0, 2)).toEqual(before);
});

it("窗口重建后只收到了思考尾部，闭合时以完整一段为准；连续历史段保持独立", () => {
  let state = seedLiveRuns({}, [{ ...start, status: "running", canCancel: true, startedAt: 10 }]);
  const complete = { ...start, status: "running" as const, recordId: "closed", thinkingSegment: "from start to end" };
  state = reduceSubagentRuns(state, { ...start, status: "running", thinkingDelta: "end" }, 20);
  state = reduceSubagentRuns(state, complete, 25);
  const prior = { ...start, status: "running" as const, thinkingSegment: "previous" };
  const run = runsForSession(hydrateSubagentRuns(state, [
    { event: start, at: 10 }, { event: prior, at: 12 }, { event: prior, at: 13 },
    { event: complete, at: 25, live: true },
  ]), "first")[0]!;
  expect(run.entries).toEqual([
    { kind: "thinking", text: "previous" }, { kind: "thinking", text: "previous" },
    { kind: "thinking", text: "from start to end" },
  ]);
});

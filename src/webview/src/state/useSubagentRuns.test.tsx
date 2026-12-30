// @vitest-environment jsdom
import { act, renderHook, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { LiveSubagent, SubagentHistoryEntry, SubagentLifecycleEvent } from "../../../shared/ipc";
import { runsForSession } from "./subagentRuns";
import { useSubagentRuns } from "./useSubagentRuns";

const live: LiveSubagent = { parentSessionId: "one", childId: "x", parentInvocationId: "first", description: "Summary",
  displayName: "Real", status: "running", startedAt: 5, phase: "running", canCancel: true };
const start = { ...live, status: "started" as const, prompt: "Only in details" };
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (cause: Error) => void;
  const promise = new Promise<T>((ok, fail) => { resolve = ok; reject = fail; });
  return { resolve, reject, promise };
}

function setup() {
  const boot = deferred<LiveSubagent[]>();
  let emit!: (event: SubagentLifecycleEvent) => void;
  const cleanup = vi.fn();
  vi.stubGlobal("innocencecode", {
    listLiveSubagents: () => boot.promise,
    onSubagentLifecycle(callback: typeof emit) { emit = callback; return cleanup; },
  });
  const open = vi.fn();
  const hook = renderHook(() => useSubagentRuns(open));
  return { ...hook, open, emitter: emit, boot, cleanup };
}

afterEach(() => vi.unstubAllGlobals());

it("窗口重载保留存活信息，归档补足真实任务；重复记录和其他会话的同号实况不互相覆盖", async () => {
  const { result, boot, emitter, unmount, cleanup, open } = setup();
  await act(async () => boot.resolve([live]));
  expect(runsForSession(result.current.state, "one")[0]?.canCancel).toBe(true);
  expect(open).not.toHaveBeenCalled();
  act(() => emitter({ ...start, parentSessionId: "other" }));
  const items: SubagentHistoryEntry[] = [
    { at: 5, event: start }, { at: 6, event: { ...live, textSegment: "Step" }, live: true, canCancel: true },
  ];
  act(() => { result.current.hydrate(items); result.current.hydrate(items); });
  expect(open).toHaveBeenCalledOnce();
  expect(runsForSession(result.current.state, "one")[0]).toMatchObject({
    prompt: start.prompt, status: "running", phase: "running", entries: [{ kind: "text", text: "Step" }],
  });
  expect(runsForSession(result.current.state, "other")[0]?.entries).toEqual([]);
  unmount();
  expect(cleanup).toHaveBeenCalledOnce();
});

it("读取存活列表期间的结束事件胜过过期列表，不再次创建活动运行", async () => {
  const { result, emitter, boot, unmount } = setup();
  act(() => emitter({ ...live, status: "completed", final: "Done" }));
  await act(async () => boot.resolve([live]));
  await waitFor(() => expect(runsForSession(result.current.state, "one").filter(run => !run.endedAt)).toEqual([]));
  unmount();
});

it.each(["history", "live", "empty", "failed"])("重载实况早于 %s 时保留实时尾部，不复活已结束调用", async mode => {
  for (const terminal of [false, true]) {
    const { result, emitter, boot, unmount } = setup();
    const events: SubagentHistoryEntry[] = [{ at: 5, event: start }, { at: 8, event: live, live: true, canCancel: true }];
    act(() => emitter(terminal ? { ...live, status: "completed", final: "Done" } : { ...live, delta: "Tail" }));
    if (mode === "history") act(() => result.current.hydrate(events));
    await act(async () => {
      if (mode === "failed") boot.reject(new Error("unavailable"));
      else boot.resolve(mode === "empty" ? [] : [live]);
    });
    if (mode !== "history") act(() => result.current.hydrate(events));
    const [run] = runsForSession(result.current.state, "one");
    expect(run).toMatchObject({ prompt: start.prompt, canCancel: !terminal, displayName: "Real", startedAt: 5 });
    if (terminal) expect(run).toMatchObject({ status: "completed", final: "Done" });
    else expect(run).toMatchObject({ status: "running", text: "Tail" });
    unmount();
  }
});

it.each(["history", "live", "empty", "failed"])("历史末条与实况已闭合正文重合，不随去重丢失控制证据（%s）", async mode => {
  const { result, emitter, boot, unmount } = setup();
  const closed = { ...live, recordId: "one-closed", textSegment: "closed", canCancel: undefined };
  const entries: SubagentHistoryEntry[] = [
    { at: 4, event: start }, { at: 5, event: live },
    { at: 7, event: closed, live: true, canCancel: true },
  ];
  act(() => emitter(closed));
  if (mode === "history") act(() => result.current.hydrate(entries));
  await act(async () => {
    if (mode === "failed") boot.reject(new Error("missing"));
    else boot.resolve(mode === "empty" ? [] : [live]);
  });
  if (mode !== "history") act(() => result.current.hydrate(entries));
  const [run] = runsForSession(result.current.state, "one");
  expect(run?.entries).toEqual([{ kind: "text", text: "closed" }]);
  expect(run?.canCancel).toBe(true);
  unmount();
});

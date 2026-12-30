// @vitest-environment jsdom
import { act, renderHook, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { SubagentHistoryEntry, SubagentLifecycleEvent } from "../../../shared/ipc";
import { useSubagentSurface } from "./useSubagentSurface";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (cause: Error) => void;
  const promise = new Promise<T>((ok, fail) => { resolve = ok; reject = fail; });
  return { resolve, reject, promise };
}

function setup() {
  const stop = deferred<boolean>();
  const old = deferred<SubagentHistoryEntry[]>();
  const archive = vi.fn(async (id: string) => id === "one" ? old.promise : []);
  const cancel = vi.fn(async (_parent: string, _child: string, _invocation?: string) => stop.promise);
  let emit!: (event: SubagentLifecycleEvent) => void;
  vi.stubGlobal("innocencecode", {
    onSubagentLifecycle(fn: typeof emit) { emit = fn; return () => {}; },
    listSubagentHistory: archive, listLiveSubagents: async () => [], cancelSubagent: cancel,
  });
  const show = vi.fn();
  const activate = vi.fn();
  const opts = {
    t: (key: string) => key, activeId: "one", loading: false, unavailable: false, archived: {},
    parents: [{ id: "one", title: "Same" }, { id: "two", title: "Same", workspaceRoot: "/projects/second" }],
    tabs: [{ kind: "aux" as const, id: "other", sessionId: "side", createdAt: 1 }],
    current: "subagents", visible: true, autoOpen: false, show, close: vi.fn(), activate,
  };
  const renders = vi.fn();
  const rendered = renderHook((input: typeof opts) => {
    renders();
    return useSubagentSurface(input);
  }, { initialProps: opts });
  return { ...rendered, opts, emit, archive, old, stop, cancel, activate, renders };
}
afterEach(() => vi.unstubAllGlobals());

const event = (parentSessionId: string): SubagentLifecycleEvent => ({
  parentSessionId, childId: "child", parentInvocationId: "same", displayName: "Chosen", agentType: "explore",
  status: "started", canCancel: true, description: "Same", prompt: "Details only",
});

it("跨父会话相同编号按所属选择，等待父会话就绪，拒绝迟到归档及重复停止", async () => {
  const { result, opts, emit, old, rerender, cancel, stop } = setup();
  act(() => { emit(event("one")); emit(event("two")); });
  act(() => {
    result.current.openChild("two", "child");
    rerender({ ...opts, activeId: "two", loading: true });
  });
  expect(result.current.selectedId).toBeNull();
  rerender({ ...opts, activeId: "two" });
  await act(async () => old.resolve([{ at: 2, event: { ...event("one"), displayName: "Wrong" } }]));
  expect(result.current.selectedId).toBe("child");
  expect(result.current.dockRuns.map(run => run.parentSessionId)).toEqual(["two"]);
  expect(result.current.source).toMatchObject({ title: "Same", projectTitle: "second" });
  const focus = result.current.source!.focusRequest!;
  act(() => result.current.overview("child"));
  expect(result.current.source!.focusRequest).toBeGreaterThan(focus);
  const oldStop = result.current.cancelDock;
  act(() => { oldStop("child"); oldStop("child"); });
  expect(cancel).toHaveBeenCalledExactlyOnceWith("two", "child", "same");
  expect(result.current.dockRuns[0]?.stopping).toBe(true);
  act(() => {
    emit({ ...event("two"), status: "completed" });
    emit({ ...event("two"), status: "running", resumed: true, parentInvocationId: "more" });
  });
  await act(async () => stop.resolve(false));
  act(() => oldStop("child"));
  expect(cancel).toHaveBeenCalledOnce();
  expect(result.current.dockRuns[0]?.cancelFailed).toBeFalsy();
  expect(result.current.dockRuns[0]?.stopping).toBeFalsy();
});

it("辅助任务返回原标签，停止拒绝只提示该运行，主会话不受干扰", async () => {
  const { result, emit, cancel, activate, stop, old } = setup();
  await act(async () => old.resolve([]));
  act(() => { emit(event("one")); emit(event("side")); });
  act(() => result.current.task("side", { invocationId: "same" }, "other"));
  expect(result.current.source?.auxiliary).toBe(true);
  expect(result.current.selectedId).toBe("child");
  await act(async () => { result.current.cancelDock("child"); stop.resolve(false); });
  expect(cancel).toHaveBeenCalledExactlyOnceWith("side", "child", "same");
  expect(result.current.dockRuns[0]?.cancelFailed).toBe(true);
  expect(result.current.activeRuns[0]?.cancelFailed).toBeFalsy();
  act(() => result.current.source?.onReturnAux?.());
  expect(activate).toHaveBeenCalledWith("other");
});

it("归档只采纳原父会话，失败可重试，失去来源后清空，不能用旧名称猜测关联", async () => {
  const { result, old, archive, opts, rerender } = setup();
  await act(async () => old.reject(new Error("unavailable")));
  expect(result.current.source?.state).toBe("error");
  archive.mockResolvedValueOnce([{ at: 2, event: event("one") }, { at: 3, event: event("two") }]);
  act(() => result.current.source?.onRetry());
  await waitFor(() => expect(result.current.source?.state).toBe("ready"));
  act(() => result.current.task("one", { title: "Same" }));
  expect(result.current.selectedId).toBeNull();
  expect(result.current.source?.unlinked).toBe(true);
  expect(result.current.sidebar.size).toBe(0);
  expect(result.current.dockRuns).toHaveLength(1);
  act(() => result.current.select("child"));
  rerender({ ...opts, parents: [] });
  expect(result.current.selectedId).toBeNull();
  expect(result.current.source?.state).toBe("gone");
  expect(result.current.dockRuns).toHaveLength(0);
});

it("从辅助标签点固定子代理入口，列表及返回继续使用那条辅助对话", async () => {
  const { opts, emit, rerender, result } = setup();
  rerender({ ...opts, current: "other" });
  await act(async () => { emit(event("side")); emit(event("one")); });
  expect(result.current.source?.sessionId).toBe("side");
  expect(result.current.dockRuns[0]?.parentSessionId).toBe("side");
  act(() => result.current.openTab());
  rerender(opts);
  expect(result.current.source?.sessionId).toBe("side");
  expect(result.current.dockRuns[0]?.parentSessionId).toBe("side");
  act(() => result.current.select("child"));
  expect(result.current.source?.returnToAux).toBeFalsy();
  act(() => result.current.openTab());
  expect(result.current.source?.sessionId).toBe("side");
  act(() => result.current.source?.onMain?.());
  expect(result.current.source?.sessionId).toBe("one");
});

it("未能加载原会话时不投影档案详情或停止按钮", async () => {
  const { opts, emit, result, rerender } = setup();
  act(() => { emit(event("one")); result.current.openChild("one", "child"); });
  rerender({ ...opts, unavailable: true });
  expect(result.current.source?.state).toBe("gone");
  expect(result.current.selectedId).toBeNull();
  expect(result.current.dockRuns).toEqual([]);
});

const running = (id: string, patch: Partial<SubagentLifecycleEvent> = {}): SubagentLifecycleEvent =>
  ({ ...event(id), status: "running", phase: "running", ...patch });

it("三条未展开轨迹的逐事件增量不驱动外层刷新，切到同号任务立即读到完整实况", async () => {
  const { old, emit, renders, result, rerender, opts, unmount } = setup();
  await act(async () => old.resolve([]));
  const owners = ["one", "two", "side"];
  act(() => {
    for (const id of owners) {
      emit(event(id));
      emit(running(id));
    }
  });
  const before = renders.mock.calls.length;
  for (let i = 0; i < 100; i++) {
    for (const id of owners) act(() => emit(running(id, { delta: id })));
  }
  const extra = renders.mock.calls.length - before;
  act(() => {
    result.current.openChild("two", "child");
    rerender({ ...opts, activeId: "two" });
  });
  expect(result.current.dockRuns[0]?.text).toBe("two".repeat(100));
  act(() => result.current.task("side", { invocationId: "same" }, "other"));
  expect(result.current.dockRuns[0]?.text).toBe("side".repeat(100));
  act(() => {
    rerender(opts);
    result.current.openChild("one", "child");
  });
  expect(result.current.dockRuns[0]?.text).toBe("one".repeat(100));
  unmount();
  expect(extra).toBe(0);
});

it("选中运行逐帧更新，背景增量与其他运行的状态变化不替换当前详情，终态和续跑及时生效", async () => {
  const { old, emit, renders, result, unmount } = setup();
  await act(async () => old.resolve([]));
  act(() => {
    emit(event("one"));
    emit(running("one"));
    emit(event("two"));
    emit(running("two"));
    result.current.openChild("one", "child");
  });
  const { activeRuns, sidebar, runsDetail, dockRuns } = result.current;
  const first = dockRuns[0]!;
  const extra = renders.mock.calls.length;
  act(() => emit(running("two", { delta: "Background" })));
  expect(renders).toHaveBeenCalledTimes(extra);
  act(() => emit(running("one", { delta: "First" })));
  const updated = result.current.dockRuns[0]!;
  expect(updated.text).toBe("First");
  expect(updated.entries).toBe(first.entries);
  expect(result.current.activeRuns).toBe(activeRuns);
  expect(result.current.sidebar).toBe(sidebar);
  expect(result.current.runsDetail).toBe(runsDetail);
  act(() => emit(running("two", { status: "completed", final: "Background" })));
  expect(result.current.sidebar.has("two")).toBe(false);
  expect(result.current.dockRuns[0]).toBe(updated);
  act(() => emit(running("one", { status: "completed", final: "First" })));
  expect(result.current.runGroups.completed[0]?.final).toBe("First");
  expect(result.current.sidebar.size).toBe(0);
  act(() => emit(running("one", { resumed: true, prompt: "Next", parentInvocationId: "new" })));
  expect(result.current.dockRuns[0]?.entries.at(-1)).toEqual({ kind: "prompt", text: "Next" });
  expect(result.current.sidebar.has("one")).toBe(true);
  act(() => emit(running("one", { delta: "Stale" })));
  expect(result.current.dockRuns[0]?.text).toBe("First");
  unmount();
});

it("收起详情期间的思考、闭合段、工具和实况预审全部保留，再展开时不重复订阅", async () => {
  const { old, emit, result, opts, renders, rerender, unmount } = setup();
  await act(async () => old.resolve([]));
  act(() => {
    emit(event("one"));
    emit(running("one"));
    result.current.openChild("one", "child");
  });
  rerender({ ...opts, visible: false });
  const before = renders.mock.calls.length;
  const fragments: Partial<SubagentLifecycleEvent>[] = [
    { thinkingDelta: "Think" }, { thinkingSegment: "Think" }, { delta: "Read" }, { textSegment: "Read" },
    { tool: { name: "Read", phase: "call", invocationId: "read", args: { path: "input" } } },
    { tool: { name: "Read", phase: "result", invocationId: "read", result: "ok",
      precheck: { decision: "ask", fallback: "undecided" }, permissionSource: "allowOnce" } },
    { delta: "Tail" },
  ];
  for (const item of fragments) act(() => emit(running("one", item)));
  const extra = renders.mock.calls.length - before;
  rerender(opts);
  const selected = result.current.dockRuns[0]!;
  expect(selected.text).toBe("ReadTail");
  expect(selected.closedTextLength).toBe(4);
  expect(selected.entries).toMatchObject([
    { kind: "thinking", text: "Think" }, { kind: "text", text: "Read" },
    { kind: "tool", tool: fragments[4]!.tool }, { kind: "tool", tool: fragments[5]!.tool },
  ]);
  expect(extra).toBe(0);
  unmount();
});

it("新身份碰撞更新短号，旧记录合并后的名称和停止权限同步呈现", async () => {
  const { emit, old, result, unmount } = setup();
  act(() => {
    emit(running("one", { displayName: undefined, delta: "Tail" }));
    result.current.openChild("one", "child");
  });
  const original = result.current.dockRuns[0]!;
  expect(original.canCancel).toBe(false);
  act(() => emit(event("two")));
  const after = result.current.dockRuns[0]!;
  expect(after.shortId).not.toBe(original.shortId);
  await act(async () => old.resolve([
    { at: 1, event: event("one") },
    { at: 2, event: running("one"), live: true, canCancel: true },
  ]));
  expect(result.current.dockRuns[0]).toMatchObject({
    displayName: "Chosen", shortId: after.shortId, canCancel: true, startedAt: 1, text: "Tail",
  });
  unmount();
});

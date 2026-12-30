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
  const rendered = renderHook(useSubagentSurface, { initialProps: opts });
  return { ...rendered, opts, emit, archive, old, stop, cancel, activate };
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

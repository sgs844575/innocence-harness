import { expect, it, vi } from "vitest";
import type { SubagentRunInfo } from "@innocenceharness/harness-agent";
import type { AgentSession } from "../src";
import { RouteSessionCache, routeCacheKey } from "../src/route-cache";
import type { RouteBuildContext } from "../src/runtime-session";
import { RuntimeSubagents } from "../src/runtime-subagents";

function fixture() {
  const cache = new RouteSessionCache({
    build: async () => { throw new Error("Unexpected session creation"); },
    settleDispose: async () => {}, log() {},
  });
  const contexts = new Map<string, RouteBuildContext>();
  const control = new RuntimeSubagents(cache, contexts, () => false);
  function add(parentSessionId: string, routeId: string) {
    const key = routeCacheKey(parentSessionId, routeId);
    contexts.set(key, { sessionId: parentSessionId, routeId, taskId: "job", messageId: "turn" });
    const current: SubagentRunInfo = {
      parentSessionId, routeId, taskId: "job", runId: "same", parentInvocationId: "inv",
      description: "short\nprivate details", displayName: "Reader", canCancel: true, startedAt: 42,
      status: "running", toolCalls: 0, final: "private report", error: "private error",
    };
    const session = { subagentRuns: vi.fn(() => [current]), cancelSubagent: vi.fn(() => true) };
    cache.commit(key, "settings", session as unknown as AgentSession);
    return { key, session, current };
  }
  return { control, add, cache };
}

it("不同父会话可有相同运行和调用编号，父会话内路由歧义时不猜选", async () => {
  const { control, add, cache } = fixture();
  const a = add("one", "main");
  const b = add("one", "branch");
  const c = add("other", "main");
  expect(control.list()).toEqual([{
    parentSessionId: "other", childId: "same", parentInvocationId: "inv", displayName: "Reader",
    description: "short", startedAt: 42, status: "running", canCancel: true,
  }]);
  expect(control.cancel("one", "same", "inv")).toBe(false);
  expect(control.cancel("other", "same", "inv")).toBe(true);
  expect(c.session.cancelSubagent).toHaveBeenCalledExactlyOnceWith("same", "inv");
  expect(a.session.cancelSubagent).not.toHaveBeenCalled();
  expect(b.session.cancelSubagent).not.toHaveBeenCalled();
  await cache.dispose(a.key);
  expect(control.cancel("one", "same", "inv")).toBe(true);
  expect(b.session.cancelSubagent).toHaveBeenCalledExactlyOnceWith("same", "inv");
});

it("缺少当前执行身份仍能展示受限状态，任务或控制状态不符不能停止", () => {
  const { control, add } = fixture();
  const { current, session } = add("one", "main");
  delete current.parentInvocationId;
  expect(control.list()).toMatchObject([{ childId: "same", canCancel: false }]);
  expect(control.cancel("one", "same", "inv")).toBe(false);
  current.parentInvocationId = "inv";
  current.taskId = "wrong";
  expect(control.list()).toEqual([]);
  expect(control.cancel("one", "same", "inv")).toBe(false);
  current.taskId = "job";
  current.canCancel = false;
  expect(control.cancel("one", "same", "inv")).toBe(false);
  expect(session.cancelSubagent).not.toHaveBeenCalled();
});

it("同一父会话另一路注册表不可核实时拒绝控制，不波及可核实的其他会话", () => {
  const { control, add } = fixture();
  const a = add("one", "main");
  const b = add("one", "branch");
  add("other", "main");
  b.session.subagentRuns.mockImplementation(() => { throw new Error("private failure"); });
  expect(control.list().map(run => run.parentSessionId)).toEqual(["other"]);
  expect(control.cancel("one", "same", "inv")).toBe(false);
  expect(control.cancel("other", "same", "inv")).toBe(true);
  expect(a.session.cancelSubagent).not.toHaveBeenCalled();
});

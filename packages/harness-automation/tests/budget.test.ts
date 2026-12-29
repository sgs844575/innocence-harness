import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createAutomationDispatcher, type AutomationDefinition, type DispatchOutcome } from "../src";
import { candidate, fixture, run, target } from "./historyFixture";

function setup() {
  const f = fixture();
  const trigger = vi.fn(f.service.trigger);
  const isIdle = vi.fn(() => true);
  const timer = createAutomationDispatcher({ list: f.service.list, trigger, isIdle });
  const sync = () => timer.sync(f.service.list());
  f.changed.mockImplementation(sync);
  return { ...f, trigger, timer, sync, isIdle };
}

describe("调度器使用真实执行次数", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("首次加载清单失败时不残留监听器，允许重试启动", async () => {
    const { service } = setup();
    await service.confirmCandidate(candidate, "A", "s");
    const off = vi.fn();
    const onActivity = vi.fn(() => off);
    const list = vi.fn(service.list).mockImplementationOnce(() => { throw new Error("private"); });
    const timer = createAutomationDispatcher({ list, trigger: vi.fn(), isIdle: () => true, onActivity });
    try {
      expect(() => timer.start()).toThrow();
      expect(onActivity).not.toHaveBeenCalled();
      timer.start();
      timer.start();
      expect(onActivity).toHaveBeenCalledOnce();
      expect(vi.getTimerCount()).toBe(1);
    } finally { await timer.dispose(); }
    expect(off).toHaveBeenCalledOnce();
  });

  it.each(["schedule", "idle"] as const)("手动试运行不重置 %s 定时器，用尽时立即停止，调额可恢复", async (kind) => {
    const { timer, service, current, trigger, sync } = setup();
    const plan = kind === "schedule" ? candidate : {
      ...candidate, trigger: { kind, expression: "Timer", idleForMs: 60_000 },
    };
    await service.confirmCandidate(plan, "A", "s", { maxRuns: 3 });
    try {
      timer.start();
      await vi.advanceTimersByTimeAsync(59_000);
      await service.trigger("job", run);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(trigger).toHaveBeenCalledExactlyOnceWith("job", expect.objectContaining({
        trigger: kind, expectedUpdatedAt: 5, routeId: "main",
      }));
      await service.trigger("job", run);
      expect(current()).toMatchObject({ runCount: 3, enabled: true, updatedAt: 5 });
      expect(vi.getTimerCount()).toBe(0);
      await vi.advanceTimersByTimeAsync(180_000);
      expect(trigger).toHaveBeenCalledOnce();
      await service.updateDefinition("job", plan, "A", "s", true, { maxRuns: 4 });
      sync();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(trigger).toHaveBeenCalledTimes(2);
      expect(current().runCount).toBe(4);
      expect(vi.getTimerCount()).toBe(0);
    } finally { await timer.dispose(); }
  });

  it.each(["changed", "silent"] as const)("最后一次出队不被自己的次数更新中止，%s 模式结束不再设时器", async (mode) => {
    const { service, timer, dispatch, current, changed, trigger } = setup();
    if (mode === "silent") changed.mockReset();
    await service.confirmCandidate(candidate, "A", "s", { maxRuns: 1 });
    let done!: (outcome: DispatchOutcome) => void;
    dispatch.mockImplementationOnce(({ execution }) => {
      execution!.start();
      return new Promise((resolve) => { done = resolve; });
    });
    try {
      timer.start();
      await vi.advanceTimersByTimeAsync(60_000);
      const request = dispatch.mock.calls[0][0];
      expect(current().history?.at(-1)?.status).toBe("running");
      expect(request.signal.aborted).toBe(false);
      done({ status: "completed" });
      await vi.advanceTimersByTimeAsync(0);
      expect(current().history?.at(-1)?.status).toBe("completed");
      expect(vi.getTimerCount()).toBe(0);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(trigger).toHaveBeenCalledOnce();
    } finally {
      done?.({ status: "cancelled" });
      await timer.dispose();
    }
  });

  it("调低上限可暂停后续触发，调高可恢复；在途请求仍随停机一并释放", async () => {
    const { service, timer, dispatch, sync } = setup();
    await service.confirmCandidate(candidate, "A", "s", { maxRuns: 3 });
    dispatch.mockImplementationOnce(({ execution, signal }) => {
      execution!.start();
      return new Promise((resolve) => signal.addEventListener("abort", () => resolve({ status: "cancelled" })));
    });
    timer.start();
    await vi.advanceTimersByTimeAsync(60_000);
    const first = dispatch.mock.calls[0][0];
    try {
      for (const maxRuns of [1, 2, 1]) {
        await service.updateDefinition("job", candidate, "A", "s", true, { maxRuns });
        sync();
        expect(first.signal.aborted).toBe(false);
      }
    } finally { await timer.dispose(); }
    expect(first.signal.aborted).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("启动跳过已用尽定义，定时器到点重查当前额度和版本，旧目标不派发", async () => {
    const limited: AutomationDefinition = {
      id: "job", name: "A", enabled: true, targetSessionId: "s", target, candidate,
      createdAt: 1, updatedAt: 2, maxRuns: 1, runCount: 1,
    };
    let current = limited;
    const trigger = vi.fn(async () => {});
    const timer = createAutomationDispatcher({ list: () => [current], trigger, isIdle: () => true });
    try {
      timer.start();
      expect(vi.getTimerCount()).toBe(0);
      current = { ...limited, maxRuns: 2, updatedAt: 3 };
      timer.sync([current]);
      await vi.advanceTimersByTimeAsync(59_999);
      current = { ...current, runCount: 2 };
      await vi.advanceTimersByTimeAsync(1);
      expect(trigger).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);
      current = { ...current, maxRuns: 3, updatedAt: 4 };
      timer.sync([current]);
      current = { ...current, updatedAt: 5, target: { ...target, taskId: "task", routeId: "fork" } };
      await vi.advanceTimersByTimeAsync(60_000);
      expect(trigger).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(trigger).toHaveBeenCalledExactlyOnceWith("job", expect.objectContaining({ routeId: "fork", expectedUpdatedAt: 5 }));
    } finally { await timer.dispose(); }
  });
});

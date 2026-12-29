import { afterEach, describe, expect, it, vi } from "vitest";
import { createAutomationService, type AutomationRun, type DispatchOutcome } from "../src";
import { candidate, fixture, manual, run, target, timed } from "./historyFixture";

const idle = { ...candidate, trigger: { kind: "idle", expression: "Idle", idleForMs: 60_000 } } as const;
const completed = { status: "completed" } as const;
const failed = { status: "failed" } as const;
const cancelled = { status: "cancelled" } as const;

function wait() {
  let done!: (result?: DispatchOutcome) => void;
  const promise = new Promise<DispatchOutcome | void>((resolve) => { done = resolve; });
  return { promise, done };
}

describe("预留、真实启动及终态", () => {
  afterEach(() => vi.useRealTimers());

  it.each([run, { ...run, runOnce: undefined }, timed, { ...timed, trigger: "idle" as const }])(
    "$trigger 均先登记再执行，出队才计数，完成后保持启用但不超额", async (input) => {
      const { service, current, store, dispatch, changed, options } = fixture();
      const enabled = await service.confirmCandidate(input.trigger === "idle" ? idle : candidate, "A", "s", { maxRuns: 1 });
      const events: string[] = [];
      changed.mockImplementation((id: string) => {
        expect(id).toBe("job");
        events.push(current().history!.at(-1)!.status);
      });
      const queued = wait();
      dispatch.mockReturnValueOnce(queued.promise);
      const pending = service.trigger("job", { ...input, expectedUpdatedAt: 5 });
      const { execution, signal } = dispatch.mock.calls[0][0];
      expect(execution?.id).toMatch(/^automation_[\da-f-]{36}$/);
      expect(execution?.target).toEqual(target);
      const entry: AutomationRun = {
        id: execution!.id, target, reservedAt: 5, definitionUpdatedAt: 5, trigger: input.trigger, status: "reserved",
      };
      expect(current()).toEqual({ ...enabled, runCount: 0, history: [entry] });
      await expect(service.trigger("job", run)).rejects.toThrow("already running");
      await expect(createAutomationService(options).trigger("job", input)).rejects.toThrow();
      execution!.start();
      expect(() => execution!.start()).toThrow();
      expect(current()).toMatchObject({ runCount: 1, history: [{ ...entry, status: "running", startedAt: 5 }] });
      expect(signal.aborted).toBe(false);
      queued.done(completed);
      await expect(pending).resolves.toEqual(completed);
      expect(current()).toEqual({
        ...enabled, runCount: 1, history: [{ ...entry, status: "completed", startedAt: 5, endedAt: 5 }],
      });
      expect(events).toEqual(["reserved", "running", "completed"]);
      expect(signal.aborted).toBe(true);
      expect(store.save).toHaveBeenCalledTimes(4);
      await expect(service.trigger("job", run)).rejects.toThrow("limit");
      expect(dispatch).toHaveBeenCalledOnce();
    },
  );

  it("自动来源必须与原计划完全匹配，手动试运行首轮固定旧绑定证据，拒绝过期版本与同名替换", async () => {
    const { current, rows, dispatch, service, resolveTarget } = fixture();
    const first = await service.confirmCandidate(candidate, "A", "s");
    const legacy = { ...first };
    delete legacy.target;
    rows.set(first.id, legacy);
    await expect(service.trigger("job", { ...run, expectedUpdatedAt: 0 })).rejects.toThrow("stale");
    await expect(service.trigger("job", { ...timed, trigger: "idle" })).rejects.toThrow("trigger");
    expect(dispatch).not.toHaveBeenCalled();
    await expect(service.trigger("job", run)).resolves.toEqual(completed);
    expect(current()).toMatchObject({ target, updatedAt: legacy.updatedAt, runCount: 1 });
    resolveTarget.mockReturnValue({ ...target, sessionCreatedAt: 2 });
    await expect(service.trigger("job", run)).rejects.toThrow("target");
    expect(dispatch).toHaveBeenCalledOnce();
    expect(current().history).toHaveLength(1);
  });

  it("未绑定手动临时目标仅写入本次历史，忽略客户端提交的任务号和路由", async () => {
    const { current, service, resolveTarget, dispatch } = fixture();
    const actual = { ...target, taskId: "task", routeId: "route.1" };
    resolveTarget.mockReturnValue(actual);
    await service.confirmCandidate(manual, "A");
    await service.trigger("job", { ...run, taskId: "forged", routeId: "other" });
    expect(dispatch.mock.calls[0][0]).toMatchObject({ sessionId: "s", taskId: "task", routeId: "route.1", execution: { target: actual } });
    expect(current().targetSessionId).toBeUndefined();
    expect(current().target).toBeUndefined();
    expect(current().history?.[0].target).toEqual(actual);
    resolveTarget.mockReturnValue({ ...target, sessionId: "second" });
    await service.trigger("job", { ...run, sessionId: "second" });
    expect(current().history?.map((r) => r.target.sessionId)).toEqual(["s", "second"]);
  });

  it("丢失目标的定时任务不能借试运行选择任意会话", async () => {
    const { service, rows, dispatch } = fixture();
    const first = await service.confirmCandidate(candidate, "A", "s");
    rows.set(first.id, { ...first, target: undefined, targetSessionId: undefined });
    await expect(service.trigger("job", run)).rejects.toThrow("target");
    expect(dispatch).not.toHaveBeenCalled();
  });

  it("只改次数不干扰已启动的回合，但必须立即撤销旧版本的排队预约", async () => {
    const { service, current, dispatch } = fixture();
    await service.confirmCandidate(candidate, "A", "s", { maxRuns: 1 });
    const queued = wait();
    dispatch.mockReturnValueOnce(queued.promise);
    const pending = service.trigger("job", run);
    await service.updateDefinition("job", candidate, "A", "s", true, { maxRuns: 2 });
    const request = dispatch.mock.calls[0][0];
    queued.done();
    expect(request.signal.aborted).toBe(true);
    expect(() => request.execution!.start()).toThrow();
    await expect(pending).resolves.toMatchObject(cancelled);
    expect(current()).toMatchObject({ maxRuns: 2, runCount: 0, history: [{ status: "cancelled" }] });
  });

  it.each(["reserved", "running"])("在 %s 通知中同步收到停止，不调用后续模型", async (phase) => {
    const { service, changed, current, dispatch } = fixture();
    await service.confirmCandidate(candidate, "A", "s");
    const controller = new AbortController();
    const model = vi.fn();
    dispatch.mockImplementationOnce(async ({ execution }) => {
      execution!.start();
      model();
      return completed;
    });
    changed.mockImplementation(() => {
      if (current().history?.at(-1)?.status === phase) controller.abort();
    });
    await expect(service.trigger("job", { ...run, signal: controller.signal })).resolves.toMatchObject(cancelled);
    expect(model).not.toHaveBeenCalled();
    expect(current()).toMatchObject({ runCount: phase === "reserved" ? 0 : 1, history: [{ status: "cancelled" }] });
  });

  it.each(["target", "route", "disable", "version", "count"] as const)(
    "排队期间的 %s 变化在出队再核，失败后不能重试旧许可或报告假成功", async (cause) => {
      const { service, current, resolveTarget, dispatch, rows } = fixture();
      await service.confirmCandidate(candidate, "A", "s", { maxRuns: 1 });
      const queued = wait();
      dispatch.mockReturnValueOnce(queued.promise);
      const pending = service.trigger("job", run);
      const { execution } = dispatch.mock.calls[0][0];
      if (cause === "target") resolveTarget.mockReturnValueOnce({ ...target, workspaceId: "b".repeat(64) });
      if (cause === "route") resolveTarget.mockReturnValueOnce({ ...target, taskId: "t", routeId: "new" });
      if (cause === "disable") rows.set("job", { ...current(), enabled: false });
      if (cause === "version") rows.set("job", { ...current(), updatedAt: 6 });
      if (cause === "count") rows.set("job", { ...current(), runCount: 1 });
      expect(() => execution!.start()).toThrow();
      expect(() => execution!.start()).toThrow();
      queued.done(completed);
      await expect(pending).resolves.toMatchObject(failed);
      expect(current().history?.[0]).toMatchObject({ status: "failed", endedAt: 5 });
      expect(current().history?.[0].startedAt).toBeUndefined();
      expect(current().runCount).toBe(cause === "count" ? 1 : 0);
    },
  );

  it.each(["failed", "cancelled", "missing", "throw", "unstarted"] as const)(
    "%s 不能被产出或空回执误判为成功，只有开始后的执行占用次数", async (cause) => {
      const { current, dispatch, service } = fixture();
      await service.confirmCandidate(candidate, "A", "s", { maxRuns: 1 });
      dispatch.mockImplementationOnce(async ({ execution }) => {
        if (cause === "unstarted") return completed;
        execution!.start();
        if (cause === "throw") throw new Error("private detail");
        if (cause === "missing") return { productive: true };
        return { status: cause };
      });
      await expect(service.trigger("job", run)).resolves.toMatchObject(cause === "cancelled" ? cancelled : failed);
      const status = cause === "missing" || cause === "throw" ? "unknown" : cause === "cancelled" ? "cancelled" : "failed";
      expect(current()).toMatchObject({ runCount: cause === "unstarted" ? 0 : 1, history: [{ status }] });
      expect(JSON.stringify(current())).not.toContain("private");
    },
  );

  it.each(["reserve", "start", "finish"] as const)("持久化在 %s 失败时不虚构成功或漏计", async (where) => {
    const { current, service, dispatch, store, changed } = fixture();
    await service.confirmCandidate(candidate, "A", "s");
    const save = store.save.getMockImplementation()!;
    store.save.mockImplementation((definition) => {
      const status = definition.history?.at(-1)?.status;
      if (status === { reserve: "reserved", start: "running", finish: "completed" }[where]) throw new Error("private");
      save(definition);
    });
    if (where === "reserve") {
      await expect(service.trigger("job", run)).rejects.toThrow();
      expect(dispatch).not.toHaveBeenCalled();
      expect(current().history).toBeUndefined();
      expect(changed).not.toHaveBeenCalled();
      store.save.mockImplementation(save);
      await expect(service.trigger("job", run)).resolves.toEqual(completed);
      return;
    }
    await expect(service.trigger("job", run)).resolves.toMatchObject(failed);
    expect(changed).toHaveBeenCalledTimes(2);
    if (where === "start") {
      expect(current()).toMatchObject({ runCount: 0, history: [{ status: "failed" }] });
    } else {
      expect(current()).toMatchObject({ runCount: 1, history: [{ status: "running" }] });
      await expect(service.trigger("job", run)).rejects.toThrow();
    }
  });

  it("裁剪仅保留最近 100 条，重新创建服务、启停及改绑都保留累计次数", async () => {
    const { service, options, current } = fixture();
    const ids: string[] = [];
    await service.confirmCandidate(candidate, "A", "s", { maxRuns: 103 });
    for (let i = 0; i < 103; i++) {
      await service.trigger("job", run);
      ids.push(current().history!.at(-1)!.id);
    }
    expect(new Set(ids).size).toBe(103);
    expect(current().history!.map((row) => row.id)).toEqual(ids.slice(3));
    await service.setEnabled("job", false);
    await service.setEnabled("job", true);
    const reopened = createAutomationService(options);
    await reopened.updateDefinition("job", candidate, "Other", "moved", true);
    await expect(reopened.trigger("job", { ...run, sessionId: "moved" })).rejects.toThrow("limit");
    await reopened.updateDefinition("job", candidate, "Other", "moved", true, { maxRuns: 104 });
    await expect(reopened.trigger("job", { ...run, sessionId: "moved" })).resolves.toEqual(completed);
    expect(current().runCount).toBe(104);
    expect(current().history?.at(0)?.id).toBe(ids[4]);
    expect(current().history?.at(-1)?.target.sessionId).toBe("moved");
  });

  it.each(["timeout", "signal", "shutdown", "disable", "edit", "retarget", "delete"] as const)(
    "%s 中止排队项，不计次数，终态只合并到最新原条目", async (cause) => {
      vi.useFakeTimers();
      const { service, current, dispatch } = fixture();
      await service.confirmCandidate(candidate, "A", "s");
      const queue = wait();
      dispatch.mockReturnValueOnce(queue.promise);
      const controller = new AbortController();
      const pending = service.trigger("job", { ...run, signal: controller.signal });
      const { execution, signal } = dispatch.mock.calls[0][0];
      let shutdown: Promise<void> | undefined;
      if (cause === "timeout") await vi.advanceTimersByTimeAsync(60_000);
      if (cause === "signal") controller.abort();
      if (cause === "shutdown") shutdown = service.cancelPending?.();
      if (cause === "disable") await service.setEnabled("job", false);
      if (cause === "edit") await service.updateDefinition("job", candidate, "B", "s", true);
      if (cause === "retarget") await service.updateDefinition("job", candidate, "B", "other", true);
      if (cause === "delete") service.deleteDefinition("job");
      expect(signal.aborted).toBe(true);
      expect(() => execution!.start()).toThrow();
      queue.done(completed);
      await expect(pending).resolves.toMatchObject(cancelled);
      await shutdown;
      expect(() => execution!.start()).toThrow();
      expect(vi.getTimerCount()).toBe(0);
      if (cause === "delete") expect(current()).toBeUndefined();
      else {
        expect(current()).toMatchObject({ runCount: 0, history: [{ status: "cancelled", target }] });
        if (cause === "disable") expect(current().enabled).toBe(false);
        if (cause === "edit") expect(current().name).toBe("B");
        if (cause === "retarget") expect(current().target).toMatchObject({ sessionId: "other" });
      }
    },
  );

  it("修改额度不打断已经开始的最后一轮，执行内容替换后取消仍计数", async () => {
    const { service, current, dispatch } = fixture();
    await service.confirmCandidate(candidate, "A", "s", { maxRuns: 2 });
    for (const name of ["A", "B"]) {
      const queue = wait();
      dispatch.mockImplementationOnce(({ execution }) => { execution!.start(); return queue.promise; });
      const pending = service.trigger("job", timed);
      const { signal } = dispatch.mock.calls.at(-1)![0];
      await service.updateDefinition("job", candidate, name, "s", true, { maxRuns: 1 });
      expect(signal.aborted).toBe(name === "B");
      queue.done(completed);
      await expect(pending).resolves.toMatchObject(name === "A" ? completed : cancelled);
      expect(current().name).toBe(name);
      await service.updateDefinition("job", candidate, name, "s", true, { maxRuns: 2 });
    }
    expect(current().history?.map((entry) => entry.status)).toEqual(["completed", "cancelled"]);
    expect(current().runCount).toBe(2);
  });

  it("完成自停循环保留本轮真实终态与步频信号", async () => {
    const { service, current, dispatch, rows } = fixture();
    const first = await service.confirmCandidate(candidate, "A", "s");
    rows.set("job", { ...first, loop: { loopFile: "checks.md" } });
    dispatch.mockImplementationOnce(async ({ execution }) => {
      execution!.start();
      await service.setEnabled("job", false);
      return { status: "completed", productive: true };
    });
    await expect(service.trigger("job", timed)).resolves.toEqual({ status: "completed", productive: true });
    expect(current()).toMatchObject({ enabled: false, updatedAt: 6, runCount: 1, history: [{ status: "completed" }] });
  });

  it.each(["completed", "failed", "unknown", "cancelled", "unsaved", "deleted"] as const)(
    "仅在 completed 已持久化后通知一次，拒绝重复和重入，通知异常不撤销成功 %s", async (phase) => {
      const { service, current, dispatch, store } = fixture();
      await service.confirmCandidate(candidate, "A", "s");
      const events: string[] = [];
      const send = vi.fn(() => {
        events.push(current().history!.at(-1)!.status);
        throw new Error("private");
      });
      const nested = vi.fn();
      const queue = wait();
      dispatch.mockReturnValueOnce(queue.promise);
      const pending = service.trigger("job", run);
      const execution = dispatch.mock.calls[0][0].execution!;
      execution.start();
      let reentered = false;
      execution.afterCommit!(() => {
        try { execution.afterCommit!(nested); reentered = true; } catch { /* 注册已关闭 */ }
        send();
      });
      expect(() => execution.afterCommit!(nested)).toThrow();
      expect(send).not.toHaveBeenCalled();
      if (phase === "unsaved") store.save.mockImplementationOnce(() => { throw new Error("private"); });
      if (phase === "deleted") service.deleteDefinition("job");
      queue.done(phase === "failed" ? failed : phase === "cancelled" ? cancelled : phase === "unknown" ? undefined : completed);
      const result = await pending;
      expect(result?.status === "completed").toBe(phase === "completed");
      expect(send).toHaveBeenCalledTimes(phase === "completed" ? 1 : 0);
      expect(events).toEqual(phase === "completed" ? ["completed"] : []);
      expect(reentered).toBe(false);
      expect(() => execution.afterCommit!(nested)).toThrow();
      expect(nested).not.toHaveBeenCalled();
    },
  );
});

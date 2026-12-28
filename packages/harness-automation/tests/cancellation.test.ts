import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createAutomationService, type AutomationDefinition, type AutomationDispatchPort,
  type AutomationDispatchRequest, type DispatchOutcome,
} from "../src";

const candidate = {
  trigger: { kind: "schedule" as const, expression: "Every minute", everyMs: 60_000 },
  actions: [{ kind: "review" as const, command: "Review pending changes" }],
  constraints: [],
  reviewSummary: "Review",
};
const manual = { trigger: "manual", sessionId: "same", routeId: "main" } as const;
const runOnce = { ...manual, runOnce: true } as const;
const scheduled = { ...manual, trigger: "schedule" } as const;

function barrier() {
  let finish!: (result?: DispatchOutcome) => void;
  let fail!: (error: Error) => void;
  const pending = new Promise<DispatchOutcome | void>((resolve, reject) => {
    finish = resolve;
    fail = reject;
  });
  return { pending, finish, fail };
}

function setup(port?: AutomationDispatchPort) {
  const rows = new Map<string, AutomationDefinition>();
  const requests = new Map<string, AutomationDispatchRequest>();
  const work = new Map<string, ReturnType<typeof barrier>>();
  for (const id of ["one", "two"]) {
    rows.set(id, { id, name: id, candidate, targetSessionId: "same", enabled: true, createdAt: 1, updatedAt: 1 });
    work.set(id, barrier());
  }
  const store = {
    list: vi.fn(() => [...rows.values()]),
    save: vi.fn((definition: AutomationDefinition) => { rows.set(definition.id, definition); }),
    remove: vi.fn((id: string) => rows.delete(id)),
  };
  const dispatch = vi.fn((request: AutomationDispatchRequest) => {
    requests.set(request.automationId, request);
    return work.get(request.automationId)!.pending;
  });
  const service = createAutomationService({
    candidateModel: { value: {}, providerId: "p", modelId: "m" }, candidateService: { generate: vi.fn() },
    store, dispatch: port ?? { dispatch }, timeoutMs: 100, now: () => 1,
  });
  return { service, rows, store, dispatch, signal: (id: string) => requests.get(id)!.signal, work };
}

describe("按自动化定义取消执行", () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it("单次手动运行沿用同一防重和清理边界，不改定义或注册周期", async () => {
    const { service, dispatch, work, store, rows } = setup();
    rows.set("one", {
      ...rows.get("one")!, targetSessionId: undefined,
      candidate: { ...candidate, trigger: { kind: "idle", expression: "legacy" } },
    });
    const pending = service.trigger("one", runOnce);
    expect(dispatch).toHaveBeenCalledWith(expect.objectContaining({
      runOnce: true, trigger: "manual", sessionId: "same",
      candidate: expect.objectContaining({ trigger: { kind: "idle", expression: "legacy" } }),
    }));
    await expect(service.trigger("one", manual)).rejects.toThrow("already running");
    await expect(service.trigger("one", { ...runOnce, sessionId: "other" })).rejects.toThrow("already running");
    work.get("one")!.finish({ status: "completed" });
    await expect(pending).resolves.toEqual({ status: "completed" });
    expect(store.save).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("已存目标不可被任意触发覆盖，空白和无效目标不能被当成未绑定", async () => {
    const { service, dispatch, rows, work } = setup();
    work.get("one")!.finish();
    for (const input of [manual, scheduled, runOnce]) {
      await expect(service.trigger("one", { ...input, sessionId: "other" })).rejects.toThrow("target");
    }
    for (const targetSessionId of ["", "   ", 123, null]) {
      rows.set("one", { ...rows.get("one")!, targetSessionId: targetSessionId as string });
      await expect(service.trigger("one", runOnce)).rejects.toThrow("target");
    }
    expect(dispatch).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("自动触发不能冒充手动运行，普通触发不附加单次运行标记", async () => {
    const { service, dispatch, work } = setup();
    work.get("one")!.finish();
    await expect(service.trigger("one", { ...scheduled, runOnce: true })).rejects.toThrow("trigger");
    await expect(service.trigger("one", { ...manual, runOnce: "true" as never })).rejects.toThrow("trigger");
    await expect(service.trigger("one", manual)).resolves.toBeUndefined();
    expect(dispatch).toHaveBeenCalledOnce();
    expect(dispatch.mock.calls[0]![0]).not.toHaveProperty("runOnce");
  });

  it.each(["timeout", "disabled", "external", "shutdown"])("单次运行 %s 后报告取消并等待清理", async (cause) => {
    const { service, work, signal } = setup();
    const external = new AbortController();
    const pending = service.trigger("one", { ...runOnce, signal: external.signal });
    let shutdown: Promise<void> | undefined;
    if (cause === "timeout") await vi.advanceTimersByTimeAsync(100);
    if (cause === "disabled") await service.setEnabled("one", false);
    if (cause === "external") external.abort();
    if (cause === "shutdown") shutdown = service.cancelPending!();
    expect(signal("one").aborted).toBe(true);
    work.get("one")!.finish();
    await expect(pending).resolves.toMatchObject({ status: "cancelled" });
    await shutdown;
    expect(vi.getTimerCount()).toBe(0);
  });

  it("未收到终态或只有产出标记时不能推断成功，端口异常细节不进入结果", async () => {
    for (const outcome of [undefined, { productive: true }, new Error("private-fixture")]) {
      const { service } = setup({ async dispatch() {
        if (outcome instanceof Error) throw outcome;
        return outcome;
      } });
      const result = await service.trigger("one", runOnce);
      expect(result).toMatchObject({ status: "failed" });
      expect(JSON.stringify(result)).not.toContain("private-fixture");
    }
  });

  it("单次循环运行确认完成后自停不覆盖本次完成状态", async () => {
    const { service, rows } = setup({ async dispatch({ automationId }) {
      await service.setEnabled(automationId, false);
      return { status: "completed", productive: true };
    } });
    rows.set("one", { ...rows.get("one")!, loop: { loopFile: "checks.md" } });
    await expect(service.trigger("one", runOnce)).resolves.toEqual({ status: "completed", productive: true });
    expect(rows.get("one")?.enabled).toBe(false);
  });

  it("单次循环运行超时以后迟到的完成信号不能冒充自停", async () => {
    const { service, rows, work } = setup();
    rows.set("one", { ...rows.get("one")!, loop: { loopFile: "checks.md" } });
    const pending = service.trigger("one", runOnce);
    await vi.advanceTimersByTimeAsync(100);
    work.get("one")!.finish({ status: "completed" });
    await expect(pending).resolves.toMatchObject({ status: "cancelled" });
  });

  it.each(["disable", "delete", "edit", "retarget"])("%s 成功后只中止本定义，同会话的其他任务不受影响", async (action) => {
    const { service, work, signal } = setup();
    const one = service.trigger("one", manual);
    const two = service.trigger("two", scheduled);
    const committed = vi.fn(() => service.list().find((row) => row.id === "one"));
    signal("one").addEventListener("abort", committed);
    switch (action) {
      case "disable":
        await service.setEnabled("one", false);
        break;
      case "delete":
        expect(service.deleteDefinition("one")).toBe(true);
        break;
      case "edit":
        await service.updateDefinition("one", {
          ...candidate, actions: [{ kind: "review", command: "Review newest changes" }],
        }, "one", "same", true);
        break;
      case "retarget":
        await service.updateDefinition("one", candidate, "one", "another", true);
        break;
    }
    expect(signal("one").aborted).toBe(true);
    expect(committed).toHaveBeenCalledOnce();
    expect(committed.mock.results[0]?.value).toEqual(service.list().find((row) => row.id === "one"));
    expect(signal("two").aborted).toBe(false);
    work.get("one")!.finish();
    work.get("two")!.finish({ productive: true });
    await expect(Promise.all([one, two])).resolves.toEqual([undefined, { productive: true }]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("写入失败、删除失败和启用状态不变时不取消任务，取消后须待清理完成才可再次触发", async () => {
    const { service, store, work, signal } = setup();
    const pending = service.trigger("one", scheduled);
    const fail = () => { throw new Error("busy"); };
    store.save.mockImplementationOnce(fail).mockImplementationOnce(fail);
    await expect(service.setEnabled("one", false)).rejects.toThrow("busy");
    await expect(service.updateDefinition("one", candidate, "new", "same", true)).rejects.toThrow("busy");
    store.remove.mockImplementationOnce(fail).mockReturnValueOnce(false);
    expect(() => service.deleteDefinition("one")).toThrow("busy");
    expect(service.deleteDefinition("one")).toBe(false);
    await service.setEnabled("one", true);
    await service.updateDefinition("one", { ...candidate, actions: [...candidate.actions] }, "one", "same", true);
    expect(signal("one").aborted).toBe(false);
    await service.setEnabled("one", false);
    expect(signal("one").aborted).toBe(true);
    await service.setEnabled("one", true);
    await expect(service.trigger("one", manual)).rejects.toThrow("already running");
    work.get("one")!.finish();
    await pending;
    await service.trigger("one", manual);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("取消与等待包含手动和自动任务，清理中端口报错也能释放计时器和外部监听", async () => {
    const { service, work, signal } = setup();
    const external = new AbortController();
    const detach = vi.spyOn(external.signal, "removeEventListener");
    const one = service.trigger("one", { ...manual, signal: external.signal });
    const two = service.trigger("two", scheduled);
    const drained = vi.fn();
    const disposing = Promise.all([service.cancelPending!(), service.cancelPending!()]).then(drained);
    expect(signal("one").aborted).toBe(true);
    expect(signal("two").aborted).toBe(true);
    expect(external.signal.aborted).toBe(false);
    work.get("one")!.finish();
    await one;
    expect(drained).not.toHaveBeenCalled();
    expect(detach).toHaveBeenCalledOnce();
    work.get("two")!.fail(new Error("interrupted"));
    await expect(two).rejects.toThrow("interrupted");
    await disposing;
    expect(drained).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("超时仅中止过期请求，后发请求继续等待", async () => {
    const { service, work, signal } = setup();
    const one = service.trigger("one", manual);
    await vi.advanceTimersByTimeAsync(50);
    const two = service.trigger("two", scheduled);
    await vi.advanceTimersByTimeAsync(50);
    expect(signal("one").aborted).toBe(true);
    expect(signal("two").aborted).toBe(false);
    work.get("one")!.finish();
    work.get("two")!.finish();
    await Promise.all([one, two]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("执行端同步请求退出并抛错时，清理仍能等到最后一步", async () => {
    let drained: Promise<void> | undefined;
    const { service } = setup({
      dispatch({ signal }) {
        drained = service.cancelPending!();
        expect(signal.aborted).toBe(true);
        throw new Error("interrupted");
      },
    });
    await expect(service.trigger("one", manual)).rejects.toThrow("interrupted");
    await drained;
    expect(vi.getTimerCount()).toBe(0);
  });

  it("读取定义期间已取消的请求不进入执行端口", async () => {
    const { service, store, rows, dispatch, work } = setup();
    const controller = new AbortController();
    store.list.mockImplementationOnce(() => {
      controller.abort();
      return [...rows.values()];
    });
    work.get("one")!.finish();
    await service.trigger("one", { ...manual, signal: controller.signal });
    expect(dispatch).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("已完成循环可主动停用自己并保留本轮产出", async () => {
    const { service, rows } = setup({
      async dispatch({ automationId }) {
        await service.setEnabled(automationId, false);
        return { productive: true };
      },
    });
    rows.set("one", { ...rows.get("one")!, loop: { loopFile: "checks.md" } });
    await expect(service.trigger("one", scheduled)).resolves.toEqual({ productive: true });
    expect(rows.get("one")?.enabled).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });
});

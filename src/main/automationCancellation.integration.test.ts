import { afterEach, expect, it, vi } from "vitest";
import { createAutomationService, type AutomationDefinition } from "@innocenceharness/harness-automation";
import { DEFAULT_SETTINGS, HarnessRuntime, type AgentSession } from "@innocenceharness/harness-electron";
import { createAutomationRuntimeDispatch } from "./automationRuntimeAdapter";
import { createAutomationLifecycle } from "./automationLifecycle";

function gate() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

afterEach(() => vi.useRealTimers());

it("重复启用或保存未变更的定义，不改变计时器版本或取消当前调度", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const wait = gate();
  let signal: AbortSignal | undefined;
  const store = new Map<string, AutomationDefinition>();
  let now = 4;
  const service = createAutomationService({
    candidateModel: { value: {}, providerId: "test", modelId: "test" },
    candidateService: { generate: vi.fn() },
    store: { list: () => [...store.values()], save: (row) => { store.set(row.id, row); }, remove: (id) => store.delete(id) },
    dispatch: { async dispatch(request) { signal = request.signal; await wait.promise; } },
    now: () => now++,
  });
  const lifecycle = createAutomationLifecycle({ controlledService: service, isIdle: () => false });
  const candidate = {
    trigger: { kind: "schedule" as const, everyMs: 1_000, expression: "periodic" },
    actions: [{ kind: "review" as const, command: "check" }], constraints: [], reviewSummary: "fixture",
  };
  try {
    const job = await lifecycle.confirm(candidate, "review", "session");
    lifecycle.start();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(signal?.aborted).toBe(false);
    await lifecycle.setEnabled(job.id, true);
    await lifecycle.update(job.id, candidate, job.name, job.targetSessionId, true);
    expect(signal?.aborted).toBe(false);
    expect(service.list()[0]?.updatedAt).toBe(job.updatedAt);
  } finally {
    wait.resolve();
    await lifecycle.dispose();
  }
});

// 从计时器到路由队列使用实际实现。首个人工回合停在可控边界，期间允许多个定义进入同一队列。
it.each(["disable", "remove", "timeout", "dispose"] as const)(
  "排队自动化 %s 不停止前台，不执行已取消任务，其余请求仍按序执行",
  async (action) => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const started = gate();
    const release = gate();
    const calls: string[] = [];
    const notify = { send: vi.fn(async () => {}) };
    let foreground: AbortSignal | undefined;
    const agent = {
      workspaceRoot: "", registry: { tools: new Map() }, history: [],
      on: () => () => {}, dispose: async () => {},
      async run(text: string, signal: AbortSignal) {
        calls.push(text);
        if (text === "human") {
          foreground = signal;
          started.resolve();
          await release.promise;
        }
        return { completion: { finishReason: "stop", aborted: signal.aborted } };
      },
    } as unknown as AgentSession;
    const runtime = new HarnessRuntime({
      settings: () => DEFAULT_SETTINGS, pluginsForSession: () => [], agentFactory: async () => agent,
      hooks: {
        onDelta() {}, onThinking() {}, onTool() {}, onCompleted() {}, onError: vi.fn(),
        askPermission: async () => "deny", log() {},
      },
    });
    const items = new Map<string, AutomationDefinition>();
    const service = createAutomationService({
      candidateModel: { value: {}, providerId: "test", modelId: "test" },
      candidateService: { generate: vi.fn() },
      store: { list: () => [...items.values()], save: (row) => { items.set(row.id, row); }, remove: (id) => items.delete(id) },
      dispatch: createAutomationRuntimeDispatch({ runtime, sessionExists: () => true, taskRouteFor: () => undefined, notify }),
      timeoutMs: 60_000, id: () => String(items.size),
    });
    const lifecycle = createAutomationLifecycle({ controlledService: service, isIdle: () => false });
    const message = { sessionId: "session", taskId: "", routeId: "main" };
    const pending = runtime.send({ ...message, text: "human", messageId: "human" });
    try {
      await started.promise;
      await lifecycle.confirm({
        trigger: { kind: "schedule", everyMs: 1_000, expression: "periodic" },
        actions: [{ kind: "notify", command: "cancelled" }], constraints: [], reviewSummary: "fixture",
      }, "scheduled", message.sessionId);
      lifecycle.start();
      const send = vi.spyOn(runtime, "send");
      const stop = vi.spyOn(runtime, "stop");
      await vi.advanceTimersByTimeAsync(1_000);
      expect(send).toHaveBeenCalledOnce();
      const rest = runtime.send({ ...message, text: "next", messageId: "next" });
      let disposed: Promise<void> | undefined;
      if (action === "disable") await lifecycle.setEnabled("0", false);
      if (action === "remove") lifecycle.delete("0");
      if (action === "timeout") await vi.advanceTimersByTimeAsync(60_000);
      if (action === "dispose") disposed = lifecycle.dispose();
      release.resolve();
      await Promise.all([pending, rest, disposed]);
      expect(stop).not.toHaveBeenCalled();
      expect(foreground?.aborted).toBe(false);
      expect(calls).toEqual(["human", "next"]);
      expect(notify.send).not.toHaveBeenCalled();
    } finally {
      release.resolve();
      await pending;
      await lifecycle.dispose();
      await runtime.disposeAll();
    }
  },
);

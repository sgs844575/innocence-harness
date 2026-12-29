import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import {
  createAutomationService, type AutomationDefinition, type AutomationDispatchRequest, type AutomationTarget,
} from "@innocenceharness/harness-automation";
import {
  appendObservedReplyDelta, beginObservedReply, endObservedReply, markObservedReplyCompleted, markObservedReplyError,
} from "./automationReplyObserver";
import {
  createAutomationRuntimeDispatch, type AutomationRuntimePort, type ManualTurnTarget,
} from "./automationRuntimeAdapter";

type Input = Parameters<AutomationRuntimePort["send"]>[0];
function fixture(send: (input: Input) => Promise<void>, loop = false) {
  const controller = new AbortController();
  const steps: string[] = [];
  const target: AutomationTarget = {
    sessionId: "sess_chat", sessionCreatedAt: 1, routeId: "work", taskId: "task", workspaceId: "a".repeat(64),
  };
  const start = vi.fn(() => { steps.push("count"); });
  const id = "automation_" + randomUUID();
  const request: AutomationDispatchRequest = {
    automationId: "job", sessionId: "sess_chat", taskId: "task", routeId: "work", trigger: "schedule",
    signal: controller.signal, timeoutMs: 60000,
    execution: { id, target: { ...target }, start },
    candidate: {
      trigger: { kind: "schedule", expression: "Every minute", everyMs: 60000 },
      actions: [{ kind: "review", command: "Read the guide." }, { kind: "notify", command: "Done." }],
      reviewSummary: "Review pending tasks.", constraints: ["Do not edit files.", "Use local files only."],
    },
  };
  const lifecycle = {
    validate: vi.fn((root?: string) => { steps.push(root ?? "check"); }),
    start: vi.fn(() => { steps.push("publish"); }),
    dispose: vi.fn(() => { steps.push("dispose"); }),
  };
  const prepare = vi.fn((_target: ManualTurnTarget) => lifecycle);
  const notify = vi.fn(async () => {});
  const definition = { name: "Loop", loopFile: "checklist.md", updatedAt: 5 };
  const disable = vi.fn(async () => { controller.abort(); });
  const binding = vi.fn(() => ({ taskId: target.taskId, routeId: target.routeId }));
  const runtime = { send: vi.fn(send) };
  const adapter = createAutomationRuntimeDispatch({
    sessionExists: (sessionId) => sessionId === "sess_chat", taskRouteFor: binding, resolveTarget: () => target,
    prepareManualTurn: prepare, runtime, notify: { send: notify },
    loop: { definitionFor: () => loop ? definition : undefined, disable },
  });
  return { request, controller, id, steps, target, binding, lifecycle, start, prepare, notify, disable, definition,
    send: runtime.send, run: () => adapter.dispatch(request) };
}

function activate(input: Input) {
  input.onDisposition?.("started");
  input.beforePrompt?.("root");
  input.onTurnStart?.();
}

describe("受控自动化回合", () => {
  it.each(["manual", "schedule", "idle"] as const)("来源 %s 使用原始运行编号和约束，校验、计数和发布按实际时机分离", async (trigger) => {
    let send!: Input;
    let finish!: () => void;
    const f = fixture((input) => new Promise<void>((resolve) => {
      send = input;
      input.onDisposition?.("queued");
      finish = resolve;
    }));
    f.request.trigger = trigger;
    if (trigger === "manual") f.request.runOnce = true;
    if (trigger === "idle") f.request.candidate.trigger = { kind: "idle", expression: "Idle", idleForMs: 60000 };
    const pending = f.run();
    expect(f.steps).toEqual([]);
    expect(f.prepare).toHaveBeenCalledOnce();
    expect(send).toMatchObject({ sessionId: f.target.sessionId, taskId: f.target.taskId,
      routeId: f.target.routeId, messageId: f.id, signal: f.controller.signal });
    expect(send.text).toContain("no new permissions");
    expect(send.text).toContain("review: Read the guide.");
    for (const constraint of f.request.candidate.constraints) expect(send.text).toContain(constraint);
    activate(send);
    expect(f.steps).toEqual(["check", "root", "count", "check", "publish"]);
    expect(f.notify).not.toHaveBeenCalled();
    markObservedReplyCompleted(send.messageId, false);
    finish();
    await expect(pending).resolves.toEqual({ status: "completed" });
    expect(f.notify).toHaveBeenCalledOnce();
    expect(f.lifecycle.dispose).toHaveBeenCalledOnce();
    expect(() => send.beforePrompt?.("root")).toThrow();
    expect(f.start).toHaveBeenCalledOnce();
  });

  it.each(["request", "session", "task", "route", "workspace", "missing-port"] as const)(
    "%s 与实际目标不符时拒绝发送、计数和通知", async (mode) => {
      const f = fixture(async (input) => {
        activate(input);
        markObservedReplyCompleted(input.messageId, false);
      });
      if (mode === "request") f.request.taskId = "spoofed";
      if (mode === "session") f.target.sessionCreatedAt++;
      if (mode === "task") f.target.taskId = "other";
      if (mode === "route") f.binding.mockReturnValue({ taskId: "task", routeId: "different" });
      if (mode === "workspace") f.target.workspaceId = "b".repeat(64);
      const result = mode === "missing-port" ? await createAutomationRuntimeDispatch({
        runtime: { send: f.send }, sessionExists: () => true, taskRouteFor: f.binding,
      }).dispatch(f.request) : await f.run();
      expect(result).toMatchObject({ status: "failed" });
      expect(f.send).not.toHaveBeenCalled();
      expect(f.start).not.toHaveBeenCalled();
      expect(f.notify).not.toHaveBeenCalled();
    },
  );

  it.each(["queued", "prompt", "committing", "publish", "cancel", "duplicate"] as const)(
    "阶段 %s 目标失效、计数失败或取消都不发布消息与通知", async (mode) => {
      const f = fixture(async (input) => {
        input.onDisposition?.("queued");
        if (mode === "queued") f.target.routeId = "other";
        if (mode === "cancel") f.controller.abort();
        input.onDisposition?.("started");
        if (mode === "prompt") f.target.workspaceId = "b".repeat(64);
        input.beforePrompt?.("root");
        if (mode === "duplicate") input.beforePrompt?.("root");
        if (mode === "publish") f.target.sessionCreatedAt++;
        input.onTurnStart?.();
        markObservedReplyCompleted(input.messageId, false);
      });
      if (mode === "committing") f.start.mockImplementation(() => { throw new Error("private"); });
      const result = await f.run();
      expect(result).toMatchObject({ status: mode === "cancel" ? "cancelled" : "failed" });
      expect(f.start).toHaveBeenCalledTimes(["publish", "committing", "duplicate"].includes(mode) ? 1 : 0);
      expect(f.lifecycle.start).not.toHaveBeenCalled();
      expect(f.lifecycle.dispose).toHaveBeenCalledOnce();
      expect(f.notify).not.toHaveBeenCalled();
      expect(JSON.stringify(result)).not.toContain("private");
    },
  );

  it.each(["no-event", "error", "late-error", "throw", "aborted", "ignored-start"] as const)(
    "循环回执 %s 不能凭流式标记停用或通知", async (mode) => {
      const f = fixture(async (input) => {
        if (mode !== "ignored-start") activate(input);
        appendObservedReplyDelta(input.messageId, "[loop-complete]");
        if (mode === "throw") throw new Error("private");
        if (mode === "aborted") markObservedReplyCompleted(input.messageId, true);
        if (mode === "ignored-start" || mode === "late-error") markObservedReplyCompleted(input.messageId, false);
        if (mode === "error" || mode === "late-error") markObservedReplyError(input.messageId, "private");
      }, true);
      const result = await f.run();
      if (mode === "no-event") expect(result).toEqual({ productive: false });
      else expect(result).toMatchObject({ status: mode === "aborted" ? "cancelled" : "failed" });
      expect(f.disable).not.toHaveBeenCalled();
      expect(f.notify).not.toHaveBeenCalled();
      expect(f.lifecycle.dispose).toHaveBeenCalledOnce();
      expect(JSON.stringify(result)).not.toContain("private");
    },
  );

  it.each(["confirmed", "stale", "cancelled", "late-marker"] as const)(
    "循环 %s 核实原版本后才自停，成功后的内部取消不改判真实结果", async (mode) => {
      const f = fixture(async (input) => {
        activate(input);
        if (mode !== "late-marker") appendObservedReplyDelta(input.messageId, "[loop-complete]");
        markObservedReplyCompleted(input.messageId, false);
        if (mode === "stale") f.definition.updatedAt++;
        if (mode === "cancelled") f.controller.abort();
        if (mode === "late-marker") appendObservedReplyDelta(input.messageId, "[loop-complete]");
      }, true);
      const result = await f.run();
      const { text } = f.send.mock.calls[0]![0];
      expect(text).toContain("checklist.md");
      expect(text).toContain("Do not edit files.");
      expect(text).toContain("Read the guide.");
      expect(result).toMatchObject({ status: mode === "cancelled" ? "cancelled" : "completed" });
      if (mode === "confirmed") expect(f.disable).toHaveBeenCalledExactlyOnceWith("job", 5);
      else expect(f.disable).not.toHaveBeenCalled();
      expect(f.notify).toHaveBeenCalledTimes(mode === "confirmed" ? 1 : 0);
    },
  );

  it("同编号的在途回执不能被另一次受控请求清空", async () => {
    const f = fixture(async () => {});
    beginObservedReply(f.id);
    try {
      appendObservedReplyDelta(f.id, "earlier");
      await expect(f.run()).resolves.toMatchObject({ status: "failed" });
      expect(f.send).not.toHaveBeenCalled();
    } finally {
      expect(endObservedReply(f.id)).toEqual({ text: "earlier", errored: false });
    }
  });

  it("排队阶段的文本不能补成循环标记，开始前的终态也不能充作本次完成", async () => {
    const marker = fixture(async (input) => {
      appendObservedReplyDelta(input.messageId, "[loop-complete]");
      activate(input);
      markObservedReplyCompleted(input.messageId, false);
    }, true);
    await expect(marker.run()).resolves.toEqual({ status: "completed", productive: false });
    expect(marker.disable).not.toHaveBeenCalled();
    const premature = fixture(async (input) => {
      markObservedReplyCompleted(input.messageId, false);
      activate(input);
    });
    await expect(premature.run()).resolves.toMatchObject({ status: "failed" });
    expect(premature.notify).not.toHaveBeenCalled();
  });

  it.each([false, true])("成功通知等待计数端确认，只登记并投递一次，循环 %s", async (loop) => {
    const f = fixture(async (input) => {
      activate(input);
      if (loop) appendObservedReplyDelta(input.messageId, "[loop-complete]");
      markObservedReplyCompleted(input.messageId, false);
    }, loop);
    const register = vi.fn((_send: () => void) => {});
    f.request.execution!.afterCommit = register;
    await expect(f.run()).resolves.toMatchObject({ status: "completed" });
    expect(register).toHaveBeenCalledOnce();
    expect(f.notify).not.toHaveBeenCalled();
    const deliver = register.mock.calls[0]![0];
    deliver();
    deliver();
    expect(f.notify).toHaveBeenCalledOnce();
  });

  it("登记通知失败不能触发提前通知，也不撤回真实完成回执", async () => {
    const f = fixture(async (input) => {
      activate(input);
      markObservedReplyCompleted(input.messageId, false);
    });
    f.request.execution!.afterCommit = () => { throw new Error("private"); };
    await expect(f.run()).resolves.toEqual({ status: "completed" });
    expect(f.notify).not.toHaveBeenCalled();
  });

  it.each(["unknown", "completed", "storage"] as const)("接入真实计数服务核实 %s 的落账、会话和通知顺序", async (mode) => {
    let saved: AutomationDefinition = {
      id: "job", name: "Review", enabled: true, createdAt: 1, updatedAt: 1, maxRuns: 1,
      candidate: {
        trigger: { kind: "manual", expression: "manual" },
        actions: [{ kind: "notify", command: "Done." }], constraints: ["Read only."], reviewSummary: "Review pending tasks.",
      },
    };
    const target = { sessionId: "sess_1", sessionCreatedAt: 1, taskId: "", routeId: "main", workspaceId: "a".repeat(64) };
    const events: string[] = [];
    let actual: Input | undefined;
    const service = createAutomationService({
      store: {
        list: () => [structuredClone(saved)], remove: () => false,
        save(entry) {
          const status = entry.history![0]!.status;
          if (mode === "storage" && status === "completed") throw new Error("private");
          saved = structuredClone(entry);
          events.push(status);
        },
      },
      now: () => 10,
      candidateService: { generate: vi.fn() }, candidateModel: async () => { throw new Error("unused"); },
      resolveTarget: () => target,
      dispatch: createAutomationRuntimeDispatch({
        sessionExists: () => true, taskRouteFor: () => undefined, resolveTarget: () => target,
        prepareManualTurn: () => ({ validate() {}, start() { events.push("publish"); }, dispose() {} }),
        notify: { async send() { events.push("notify"); } },
        runtime: { async send(input) {
          actual = input;
          activate(input);
          if (mode !== "unknown") markObservedReplyCompleted(input.messageId, false);
        } },
      }),
    });
    const result = await service.trigger("job", { sessionId: target.sessionId, routeId: "main", trigger: "manual", runOnce: true });
    expect(actual).toMatchObject({ messageId: saved.history![0]!.id, sessionId: target.sessionId, taskId: "", routeId: "main" });
    expect(saved.runCount).toBe(1);
    expect(result).toMatchObject({ status: mode === "completed" ? "completed" : "failed" });
    expect(events).toEqual(["reserved", "running", "publish",
      ...(mode === "storage" ? [] : [mode]), ...(mode === "completed" ? ["notify"] : [])]);
  });
});

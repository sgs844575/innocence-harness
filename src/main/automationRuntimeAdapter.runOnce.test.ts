import { describe, expect, it, vi } from "vitest";
import type { AutomationDispatchRequest } from "@innocenceharness/harness-automation";
import {
  createAutomationRuntimeDispatch, type AutomationRuntimePort, type ManualTurnTarget,
} from "./automationRuntimeAdapter";
import {
  appendObservedReplyDelta, endObservedReply, markObservedReplyCompleted, markObservedReplyError,
} from "./automationReplyObserver";

type Send = AutomationRuntimePort["send"];
function fixture(send: Send, loop = false) {
  const source = new AbortController();
  const request: AutomationDispatchRequest = {
    automationId: "job", trigger: "manual", runOnce: true,
    sessionId: "saved", routeId: "ignored", taskId: "ignored",
    signal: source.signal, timeoutMs: 1_000,
    candidate: {
      trigger: { kind: "idle", expression: "Legacy" },
      actions: [{ kind: "review", command: "Read guide" }, { kind: "notify", command: "Done" }],
      constraints: [], reviewSummary: "Review pending tasks.",
    },
  };
  const lifecycle = { validate: vi.fn(), start: vi.fn(), dispose: vi.fn() };
  const prepare = vi.fn((_target: ManualTurnTarget) => lifecycle);
  const notify = vi.fn(async () => {});
  const disable = vi.fn(async () => { source.abort(); });
  const runtime = { send: vi.fn(send) };
  const dispatch = createAutomationRuntimeDispatch({
    runtime, prepareManualTurn: prepare, notify: { send: notify },
    sessionExists: (id) => id === "saved",
    taskRouteFor: () => ({ taskId: "bound", routeId: "branch" }),
    loop: { definitionFor: () => loop ? { name: "Loop", loopFile: "review.md" } : undefined, disable },
  });
  return { source, request, lifecycle, prepare, notify, disable, runtime, run: () => dispatch.dispatch(request) };
}

describe("自动化手动运行一次", () => {
  it("任务分支以宿主绑定为准，排队不建占位，出队和写入前分别校验", async () => {
    const f = fixture(async (input) => {
      expect(f.prepare).toHaveBeenCalledOnce();
      input.onDisposition?.("queued");
      expect(f.lifecycle.validate).not.toHaveBeenCalled();
      expect(f.lifecycle.start).not.toHaveBeenCalled();
      input.onDisposition?.("started");
      expect(f.lifecycle.validate).toHaveBeenCalledOnce();
      input.beforePrompt?.();
      expect(f.lifecycle.validate).toHaveBeenCalledTimes(2);
      expect(f.lifecycle.start).not.toHaveBeenCalled();
      input.onTurnStart?.();
      expect(f.lifecycle.start).toHaveBeenCalledOnce();
      markObservedReplyCompleted(input.messageId, false);
    });
    await expect(f.run()).resolves.toMatchObject({ status: "completed" });
    const sent = f.runtime.send.mock.calls[0]![0];
    expect(sent.signal).toBe(f.source.signal);
    expect(f.prepare).toHaveBeenCalledExactlyOnceWith({
      sessionId: "saved", taskId: "bound", routeId: "branch", messageId: sent.messageId,
      text: sent.text,
    });
    expect(sent).toMatchObject(f.prepare.mock.calls[0]![0]);
    expect(f.lifecycle.dispose).toHaveBeenCalledOnce();
    expect(f.notify).toHaveBeenCalledOnce();
  });

  it.each([false, true])("一次运行保留动作、约束和机器触发边界，循环模式 %s", async (loop) => {
    const f = fixture(async ({ messageId }) => { markObservedReplyCompleted(messageId, false); }, loop);
    f.request.candidate.constraints = ["Read only.", "Ask before connecting to a remote host."];
    await expect(f.run()).resolves.toMatchObject({ status: "completed" });
    const { text } = f.runtime.send.mock.calls[0]![0];
    expect(text).toContain("machine-triggered");
    expect(text).toContain("no new permissions");
    expect(text).toContain("review: Read guide\nnotify: Done");
    for (const constraint of f.request.candidate.constraints) expect(text).toContain(constraint);
    expect(text.includes("review.md")).toBe(loop);
  });

  it.each(["no-event", "delta", "error", "late-error", "throw", "validation", "before-prompt", "stop", "cancel"])(
    "%s 不得误报成功，不外泄错误，也不能遗留监听或生命周期",
    async (mode) => {
      const detail = "private-fixture";
      const f = fixture(async (input) => {
        input.onDisposition?.("started");
        input.beforePrompt?.();
        input.onTurnStart?.();
        if (mode === "throw") throw new Error(detail);
        if (mode === "delta") appendObservedReplyDelta(input.messageId, "answer");
        if (mode === "stop") {
          markObservedReplyCompleted(input.messageId, true);
          markObservedReplyError(input.messageId, detail);
        }
        if (mode === "cancel") f.source.abort();
        if (mode === "late-error") markObservedReplyCompleted(input.messageId, false);
        if (mode === "error" || mode === "late-error") markObservedReplyError(input.messageId, detail);
      });
      if (mode === "before-prompt") f.lifecycle.validate.mockImplementationOnce(() => {});
      if (mode === "validation" || mode === "before-prompt") {
        f.lifecycle.validate.mockImplementation(() => { throw new Error(detail); });
      }
      const outcome = await f.run();
      expect(outcome).toMatchObject({ status: mode === "stop" || mode === "cancel" ? "cancelled" : "failed" });
      expect(JSON.stringify(outcome)).not.toContain(detail);
      expect(f.lifecycle.dispose).toHaveBeenCalledOnce();
      expect(f.notify).not.toHaveBeenCalled();
      if (mode === "validation" || mode === "before-prompt") expect(f.lifecycle.start).not.toHaveBeenCalled();
      const id = f.runtime.send.mock.calls[0]![0].messageId;
      markObservedReplyCompleted(id, false);
      expect(endObservedReply(id)).toEqual({ text: "", errored: false });
    },
  );

  it.each(["empty", "marker", "no-event", "cancel"])("循环回合 %s 的状态独立于产出和成功后的自停", async (mode) => {
    const f = fixture(async ({ messageId, text }) => {
      expect(text).toContain("review.md");
      if (mode !== "empty") appendObservedReplyDelta(messageId, "[loop-complete]");
      if (mode !== "no-event") markObservedReplyCompleted(messageId, false);
      if (mode === "cancel") f.source.abort();
    }, true);
    const result = await f.run();
    const status = mode === "no-event" ? "failed" : mode === "cancel" ? "cancelled" : "completed";
    expect(result).toEqual({ status, productive: mode === "marker" });
    expect(f.disable).toHaveBeenCalledTimes(mode === "marker" ? 1 : 0);
    expect(f.notify).toHaveBeenCalledTimes(mode === "marker" ? 1 : 0);
    expect(f.lifecycle.dispose).toHaveBeenCalledOnce();
  });

  it("未知目标、预先中止或非法触发类型不进入运行时", async () => {
    const f = fixture(async () => {});
    f.request.sessionId = "missing";
    await expect(f.run()).resolves.toMatchObject({ status: "failed" });
    f.request.sessionId = "saved";
    f.request.trigger = "idle";
    await expect(f.run()).resolves.toMatchObject({ status: "failed" });
    f.request.trigger = "manual";
    f.source.abort();
    await expect(f.run()).resolves.toMatchObject({ status: "cancelled" });
    expect(f.prepare).not.toHaveBeenCalled();
    expect(f.runtime.send).not.toHaveBeenCalled();
  });

  it("通用手动入口保持原有返回值，不调用专用生命周期", async () => {
    const f = fixture(async () => {});
    delete f.request.runOnce;
    await expect(f.run()).resolves.toBeUndefined();
    expect(f.prepare).not.toHaveBeenCalled();
    const sent = f.runtime.send.mock.calls[0]![0];
    expect(sent.text).toBe("Controlled automation: review: Read guide\nnotify: Done");
    expect(sent).not.toHaveProperty("beforePrompt");
    expect(sent).not.toHaveProperty("onTurnStart");
    expect(sent).not.toHaveProperty("onDisposition");
  });
});

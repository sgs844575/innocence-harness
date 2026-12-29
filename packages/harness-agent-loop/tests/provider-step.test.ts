import { afterEach, describe, expect, it, vi } from "vitest";
import { Context } from "@innocenceharness/kernel";
import { streamOneHarnessStep, type HarnessStepEvent } from "@innocenceharness/harness-ai-runtime";
import { PermissionEngine } from "@innocenceharness/harness-permissions";
import type { Provider, ProviderModel, ProviderStep } from "@innocenceharness/harness-providers";
import {
  ContextManager, SUMMARIZE_SYSTEM_PROMPT, textMessage, type HarnessEvent, type Message,
} from "@innocenceharness/harness-session";
import { ToolsPlugin, type Tool } from "@innocenceharness/harness-tools";
import { runLoop, type LoopOptions } from "../src";

vi.mock("@innocenceharness/harness-ai-runtime", async (original) => ({
  ...await original<typeof import("@innocenceharness/harness-ai-runtime")>(),
  streamOneHarnessStep: vi.fn(),
}));

afterEach(() => { vi.resetAllMocks(); });
const stream = vi.mocked(streamOneHarnessStep);
const done = (model: ProviderModel): HarnessStepEvent => ({ type: "finish", metadata: {
  providerId: model.providerId, modelId: model.modelId, responseId: "response-" + model.providerId,
  finishReason: "stop", usage: { inputTokens: 12, outputTokens: 3 },
} });
const answer = { type: "text" as const, text: "Done" };
const call = (id: string) => ({ type: "toolCall" as const, id, toolName: "Read", args: {} });
const native = (id: string, values: Partial<ProviderModel> = {}): Provider & { model: ProviderModel } => ({
  id, model: { providerId: id, modelId: "same", value: {}, ...values },
  async *chat() { throw new Error("Unexpected fallback"); },
});
const dynamic = (resolveStep: NonNullable<Provider["resolveStep"]>): Provider => ({
  id: "live", resolveStep, async *chat() { throw new Error("Unexpected initial provider"); },
});

async function run(provider: Provider, options: Partial<LoopOptions> = {}, history: Message[] = [], tool?: Tool["execute"]) {
  const ctx = new Context();
  const events: HarnessEvent[] = [];
  try {
    await ctx.plugin(ToolsPlugin);
    if (tool) ctx.tools.register({
      name: "Read", description: "Read", readOnly: true, sideEffect: "none", parameters: { type: "object" },
      permissionResource: () => ({ action: "read", kind: "file", scope: "a" }), execute: tool,
    });
    const result = await runLoop(history, textMessage("user", "go"), {
      provider, tools: ctx.tools, permission: new PermissionEngine({ mode: "auto", decider: { ask: async () => "deny" } }),
      systemPrompt: "Test", workspaceRoot: "/tmp", onEvent: (event) => events.push(event), ...options,
    });
    return { result, history, events };
  } finally {
    await ctx.fiber.dispose();
  }
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

describe("每个模型步独立解析提供方", () => {
  it.each([false, true])("正在处理的步保持能力、参数与调度，下一步换模型并独立计量（子代理 %s）", async (child) => {
    const order: string[] = [];
    const flags = { tools: true, parallelTools: false };
    const options = { maxTokens: 90, customParameters: { preferences: { mode: "initial" } } };
    const first = native("a", { capabilities: flags, requestOptions: options });
    const second = native("b", { capabilities: { tools: false } });
    let current = first;
    const resolve = vi.fn(async (): Promise<ProviderStep> => {
      const provider = current;
      order.push("open-" + provider.id);
      return {
        provider, limits: { contextWindow: provider === first ? 2000 : 1000, maxOutput: 60 },
        async release() { await Promise.resolve(); order.push("close-" + provider.id); },
      };
    });
    stream.mockImplementationOnce(async function* ({ model }) {
      current = second;
      flags.parallelTools = true;
      flags.tools = false;
      options.customParameters.preferences.mode = "changed";
      yield call("first");
      yield call("second");
      yield done(model);
    }).mockImplementationOnce(async function* ({ model }) {
      yield call("not-allowed");
      yield answer;
      yield done(model);
    });
    const { result, events } = await run(dynamic(resolve),
      child ? { permissionOrigin: { kind: "subagent", childId: "child" } } : {}, [],
      async () => {
        order.push("start");
        await new Promise<void>((complete) => setImmediate(complete));
        order.push("end");
        return { content: "ok" };
      });
    expect(order).toEqual(["open-a", "close-a", "start", "end", "start", "end", "open-b", "close-b"]);
    expect(resolve).toHaveBeenCalledTimes(2);
    expect(stream.mock.calls[0]![0].tools).toHaveLength(1);
    expect(stream.mock.calls[0]![0].model).toMatchObject({
      providerId: "a", capabilities: { tools: true, parallelTools: false },
      requestOptions: { maxTokens: 60, contextWindow: 2000, customParameters: { preferences: { mode: "initial" } } },
    });
    expect(stream.mock.calls[1]![0].tools).toEqual([]);
    expect(events.filter((event) => event.type === "contextUsage")).toMatchObject([
      { providerId: "a", contextWindow: 2000 }, { providerId: "b", contextWindow: 1000 },
    ]);
    expect(result.finalText).toBe("Done");
    expect(result.stepMetadata.map((step) => step.providerId)).toEqual(["a", "b"]);
    expect(result.completion).toMatchObject({
      providerId: "b", modelId: "same", usage: { inputTokens: 24, outputTokens: 6 }, usageIncomplete: true,
    });
  });

  it("摘要与正文共用单次解析及预算，摘要期间修改设置不会串入本步", async () => {
    const limits = { contextWindow: 520, maxInput: 440, maxOutput: 500 };
    const provider = native("a", { requestOptions: { maxTokens: 450, contextWindow: 900 } });
    const release = vi.fn();
    const resolve = vi.fn(async () => ({ provider, limits, release }));
    stream.mockImplementation(async function* ({ model }) {
      limits.contextWindow = 5;
      expect(release).not.toHaveBeenCalled();
      yield answer;
      yield done(model);
    });
    const history = [textMessage("user", "x".repeat(1410)), textMessage("assistant", "old")];
    const { result, events } = await run(dynamic(resolve), {
      compactor: new ContextManager({ keepRecent: 1, contextWindow: 4, maxInput: 3, maxOutput: 1 }),
    }, history);
    expect(result.finalText).toBe("Done");
    expect(resolve).toHaveBeenCalledOnce();
    expect(release).toHaveBeenCalledOnce();
    const requests = stream.mock.calls.map(([request]) => request);
    expect(requests.map((request) => request.system)).toEqual([SUMMARIZE_SYSTEM_PROMPT, "Test"]);
    expect(requests[0].model.requestOptions!.maxTokens).toBeLessThan(180);
    expect(requests[1].model.requestOptions!.maxTokens).toBeGreaterThan(300);
    for (const request of requests) expect(request.model.requestOptions).toMatchObject({ contextWindow: 520, maxInput: 440 });
    expect(events.filter((event) => event.type === "contextUsage")).toMatchObject([{ contextWindow: 520 }]);
    expect(result.completion.usage).toEqual({ inputTokens: 24, outputTokens: 6 });
    expect(result.completion).not.toHaveProperty("usageIncomplete");
  });

  it("未指定窗口时不复用首个模型的限制；单独最大输出也传递给实际请求", async () => {
    stream.mockImplementationOnce(async function* ({ model }) { yield answer; yield done(model); });
    const { events, result } = await run(dynamic(async () => ({ provider: native("new"), limits: { maxOutput: 15 } })), {
      compactor: new ContextManager({ contextWindow: 2, maxInput: 1, maxOutput: 1 }),
    });
    expect(result.finalText).toBe("Done");
    expect(stream.mock.calls[0]![0].model.requestOptions).toEqual({ maxTokens: 15 });
    expect(events.find((event) => event.type === "contextUsage")).toMatchObject({ providerId: "new", contextWindow: undefined });
  });

  it("下一步工厂异常不泄露配置、不回退旧模型、不重复原响应编号和计量事件", async () => {
    const release = vi.fn();
    const provider = native("old");
    const resolve = vi.fn<NonNullable<Provider["resolveStep"]>>()
      .mockResolvedValueOnce({ provider, release })
      .mockRejectedValueOnce(new Error("secret-value"));
    stream.mockImplementationOnce(async function* ({ model }) { yield call("one"); yield done(model); });
    const { events, history, result } = await run(dynamic(resolve), {}, [], async () => ({ content: "ok" }));
    expect(release).toHaveBeenCalledOnce();
    expect(stream).toHaveBeenCalledOnce();
    expect(events.filter((event) => event.type === "contextUsage")).toHaveLength(1);
    expect(result.completion).toMatchObject({ finishReason: "error", usage: { inputTokens: 12, outputTokens: 3 } });
    expect(result.completion).not.toHaveProperty("responseId");
    expect(JSON.stringify([events, history, result])).not.toContain("secret-value");
  });

  it.each(["blocked", "stream-error", "cancelled"] as const)("提前退出 %s 均释放且不暴露清理异常", async (reason) => {
    const controller = new AbortController();
    const release = vi.fn(async () => { throw new Error("secret-release"); });
    const provider = dynamic(async (signal) => {
      expect(signal).toBe(controller.signal);
      return { provider: native("a"), limits: reason === "blocked" ? { maxInput: 1 } : undefined, release };
    });
    stream.mockImplementationOnce(async function* () {
      try {
        if (reason === "cancelled") {
          controller.abort();
          yield { type: "abort" };
        } else {
          yield { type: "error", error: { message: "Model stopped" } };
        }
      } finally {
        expect(release).not.toHaveBeenCalled();
      }
    });
    const outcome = await run(provider, { signal: controller.signal });
    expect(release).toHaveBeenCalledOnce();
    expect(stream).toHaveBeenCalledTimes(reason === "blocked" ? 0 : 1);
    expect(outcome.result.completion.finishReason).toBe(reason === "cancelled" ? "aborted" : "error");
    expect(JSON.stringify(outcome)).not.toContain("secret-release");
  });

  it("工厂提前截断中止事件时仍立即结束，迟到结果仅释放一次", async () => {
    const controller = new AbortController();
    const entered = deferred<void>();
    const delivery = deferred<ProviderStep>();
    const released = deferred<void>();
    const release = vi.fn(() => released.resolve());
    let stopped = false;
    const pending = run(dynamic(async (signal) => {
      signal!.addEventListener("abort", (event) => event.stopImmediatePropagation(), { once: true });
      entered.resolve();
      return delivery.promise;
    }), { signal: controller.signal }).then(({ result }) => { stopped = result.aborted; });
    await entered.promise;
    controller.abort();
    await new Promise<void>((resolve) => setImmediate(resolve));
    const stoppedBeforeDelivery = stopped;
    delivery.resolve({ provider: native("late"), release });
    await Promise.all([pending, released.promise]);
    expect(stoppedBeforeDelivery).toBe(true);
    expect(release).toHaveBeenCalledOnce();
    expect(stream).not.toHaveBeenCalled();
  });

  it("取消等待中的工厂立即结束，迟到构造结果仅释放而不发送", async () => {
    const controller = new AbortController();
    const entered = deferred<void>();
    const provided = deferred<ProviderStep>();
    const released = deferred<void>();
    const release = vi.fn(() => { released.resolve(); });
    const pending = run(dynamic(async () => { entered.resolve(); return provided.promise; }), { signal: controller.signal });
    await Promise.race([entered.promise, pending]);
    controller.abort(new Error("private-reason"));
    const { result, events } = await pending;
    expect(result.aborted).toBe(true);
    expect(events.some((event) => event.type === "error")).toBe(false);
    provided.resolve({ provider: native("late"), release });
    await released.promise;
    expect(release).toHaveBeenCalledOnce();
    expect(stream).not.toHaveBeenCalled();
  });

  it("取得解析入口本身异常也不能暴露配置或改用旧提供方", async () => {
    const provider = native("old");
    Object.defineProperty(provider, "resolveStep", { get() { throw new Error("private-value"); } });
    const outcome = await run(provider);
    expect(outcome.result.completion.finishReason).toBe("error");
    expect(JSON.stringify(outcome)).not.toContain("private-value");
    expect(stream).not.toHaveBeenCalled();
  });

  it("清理失败不丢弃成功响应，不覆盖本步计量", async () => {
    const release = vi.fn(async () => { throw new Error("private-value"); });
    stream.mockImplementationOnce(async function* ({ model }) {
      yield answer;
      yield done(model);
    });
    const outcome = await run(dynamic(async () => ({ provider: native("new"), release })));
    expect(release).toHaveBeenCalledOnce();
    expect(outcome.result).toMatchObject({
      finalText: "Done", completion: { finishReason: "stop", providerId: "new", responseId: "response-new" },
    });
    expect(JSON.stringify(outcome)).not.toContain("private-value");
  });
});

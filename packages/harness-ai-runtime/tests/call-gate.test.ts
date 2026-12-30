import { getEventListeners } from "node:events";
import { APICallError, type LanguageModelV3StreamPart as Part } from "@ai-sdk/provider";
import type { ModelCallGate, ModelCallReceipt, ProviderModel } from "@innocenceharness/harness-providers";
import { convertArrayToReadableStream, MockLanguageModelV3 } from "ai/test";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { createPermissionVerdictService, createStructuredOutputPort, streamOneHarnessStep, type HarnessStepEvent } from "../src";

const usage = {
  inputTokens: { total: 12, noCache: 9, cacheRead: 3, cacheWrite: 0 },
  outputTokens: { total: 5, text: 4, reasoning: 1 },
};
const counts = { inputTokens: 12, outputTokens: 5, totalTokens: 17, cachedInputTokens: 3, reasoningTokens: 1 };
const finishReason = { unified: "stop" as const, raw: "stop" };
const finish: Part = { type: "finish", usage, finishReason };
const reply = {
  content: [{ type: "text" as const, text: '{"answer":"ok"}' }], warnings: [], usage, finishReason,
};
const text: Part[] = [
  { type: "text-start", id: "t" }, { type: "text-delta", id: "t", delta: "ok" }, { type: "text-end", id: "t" },
];
const prompt = {
  system: "Answer.", tools: [], messages: [{ role: "user" as const, parts: [{ type: "text" as const, text: "Hi" }] }],
};
const schema = z.object({ answer: z.string() });
const privateDetail = "private-ledger-path";
const unavailable = () => new Error(privateDetail);
const retryable = () => new APICallError({
  url: "https://example.invalid", requestBodyValues: {}, message: "Transient", isRetryable: true,
  responseHeaders: { "retry-after-ms": "0" },
});

function meter() {
  const finish = vi.fn<ModelCallReceipt["finish"]>().mockResolvedValue(undefined);
  const cancel = vi.fn<ModelCallReceipt["cancel"]>().mockResolvedValue(undefined);
  const begin = vi.fn<ModelCallGate["begin"]>().mockImplementation(async () => ({ finish, cancel }));
  return { begin, finish, cancel };
}

function carrier(value: unknown, callGate: ModelCallGate, streaming = true): ProviderModel {
  return { value, modelId: "m", providerId: "p", callGate, capabilities: { streaming } };
}
const eventsFor = async (model: ProviderModel, signal?: AbortSignal) => {
  const events: HarnessStepEvent[] = [];
  for await (const event of streamOneHarnessStep({ ...prompt, model, signal })) events.push(event);
  return events;
};
const makeStream = (parts: Part[] = [...text, finish]) => ({ stream: convertArrayToReadableStream(parts) });
const execute = (path: string, value: unknown, gate: ModelCallGate, signal?: AbortSignal) => {
  const model = carrier(value, gate, path !== "single");
  if (path === "structured") return createStructuredOutputPort().generate({ model, schema, messages: prompt.messages, signal });
  return eventsFor(model, signal);
};

describe.each(["single", "stream", "structured"])("真实请求入口 %s", (path) => {
  it("底层因暂时故障重试时，每次调用各自取票、独立结清，只有一次带用量", async () => {
    const order: string[] = [];
    const gate = meter();
    gate.begin.mockImplementation(async () => {
      order.push("begin");
      return {
        cancel: gate.cancel,
        async finish(usage) { order.push(usage ? "priced" : "unknown"); await gate.finish(usage); },
      };
    });
    const sent = () => {
      order.push("request");
      if (order.length === 2) throw retryable();
    };
    const value = new MockLanguageModelV3({
      doGenerate: async () => { sent(); return reply; }, doStream: async () => { sent(); return makeStream(); },
    });
    await execute(path, value, gate);
    expect(order).toEqual(["begin", "request", "unknown", "begin", "request", "priced"]);
    expect(gate.finish).toHaveBeenCalledTimes(2);
    expect(gate.finish).toHaveBeenLastCalledWith(counts);
    expect(gate.cancel).not.toHaveBeenCalled();
  });

  it("重试前被预算拒绝时，无第二次底层请求且错误不包含账本内容", async () => {
    const gate = meter();
    gate.begin.mockResolvedValueOnce({ finish: gate.finish, cancel: gate.cancel }).mockRejectedValue(unavailable());
    const value = new MockLanguageModelV3({
      doGenerate: async () => { throw retryable(); }, doStream: async () => { throw retryable(); },
    });
    const outcome = await execute(path, value, gate).catch((error) => String(error));
    expect(JSON.stringify(outcome)).not.toContain(privateDetail);
    expect(gate.begin).toHaveBeenCalledTimes(2);
    expect(gate.finish).toHaveBeenCalledOnce();
    expect(value.doStreamCalls.length + value.doGenerateCalls.length).toBe(1);
  });

  it("准入中取消，迟到回执只撤销，不送模型", async () => {
    const gate = meter();
    const controller = new AbortController();
    gate.begin.mockImplementationOnce(async () => {
      controller.abort();
      return { finish: gate.finish, cancel: gate.cancel };
    });
    const value = new MockLanguageModelV3({ doStream: makeStream(), doGenerate: reply });
    await execute(path, value, gate, controller.signal).catch(() => {});
    expect(gate.cancel).toHaveBeenCalledOnce();
    expect(gate.finish).not.toHaveBeenCalled();
    expect(value.doStreamCalls.length + value.doGenerateCalls.length).toBe(0);
  });

  it("未启用范围时可照常完成，也不额外登记", async () => {
    const gate = meter();
    gate.begin.mockResolvedValue(undefined);
    const value = new MockLanguageModelV3({ doStream: makeStream(), doGenerate: reply });
    await execute(path, value, gate);
    expect(gate.begin).toHaveBeenCalledOnce();
    expect(gate.finish).not.toHaveBeenCalled();
    expect(value.doStreamCalls.length + value.doGenerateCalls.length).toBe(1);
  });

  it("无法结算时不得伪装完成或重发，无原始错误泄露", async () => {
    const gate = meter();
    gate.finish.mockRejectedValue(unavailable());
    const value = new MockLanguageModelV3({ doStream: makeStream(), doGenerate: reply });
    const outcome = await execute(path, value, gate).catch((error) => String(error));
    expect(JSON.stringify(outcome)).not.toContain(privateDetail);
    expect(Array.isArray(outcome) ? outcome.some((item) => item.type === "error") : typeof outcome === "string").toBe(true);
    expect(gate.finish).toHaveBeenCalledOnce();
    expect(gate.cancel).not.toHaveBeenCalled();
    expect(value.doStreamCalls.length + value.doGenerateCalls.length).toBe(1);
  });
});

describe("计量先于上层解析", () => {
  it("模型预审同样先检查准入，拒绝不产生调用；结构化响应取一次用量", async () => {
    const gate = meter();
    gate.begin.mockRejectedValueOnce(unavailable());
    const value = new MockLanguageModelV3({ doGenerate: {
      ...reply, content: [{ type: "text", text: '{"decision":"deny","reason":"Review first"}' }],
    } });
    const service = createPermissionVerdictService(createStructuredOutputPort());
    const request = { model: carrier(value, gate), subject: {
      toolName: "update", resource: { action: "write", kind: "file", scope: "local" }, readOnly: false,
      sideEffect: "write", args: {}, recentDenials: [],
    } };
    await expect(service.classify(request)).rejects.toMatchObject({ code: "generation-failed" });
    expect(value.doGenerateCalls).toHaveLength(0);
    expect(gate.finish).not.toHaveBeenCalled();
    await expect(service.classify(request)).resolves.toMatchObject({ verdict: { decision: "deny" } });
    expect(value.doGenerateCalls).toHaveLength(1);
    expect(gate.finish).toHaveBeenCalledExactlyOnceWith(counts);
  });

  it.each(["schema", "badJson", "mixed", "length"])("结构化响应 %s 不能丢账", async (reason) => {
    const gate = meter();
    const value = new MockLanguageModelV3({
      doGenerate: {
        ...reply,
        ...(reason === "mixed" && { response: { body: { choices: [{ message: { audio: { data: "part" } } }] } } }),
        ...(reason === "length" && { finishReason: { unified: "length" as const, raw: "length" } }),
        ...(reason === "schema" && { content: [{ type: "text" as const, text: '{"answer":42}' }] }),
        ...(reason === "badJson" && { content: [{ type: "text" as const, text: "none" }] }),
      },
    });
    await expect(execute("structured", value, gate)).rejects.toThrow();
    expect(gate.finish).toHaveBeenCalledExactlyOnceWith(counts);
  });

  it("工具、无工具的摘要和后续主请求共用门禁且不外送票据", async () => {
    const gate = meter();
    const value = new MockLanguageModelV3({ doStream: async () => makeStream() });
    const model = carrier(value, gate);
    for (const tools of [[], [{ name: "search", description: "Find", parameters: {} }]]) {
      for await (const _event of streamOneHarnessStep({ ...prompt, model, tools })) { /* drain */ }
    }
    expect(gate.begin).toHaveBeenCalledTimes(2);
    expect(gate.finish.mock.calls).toEqual([[counts], [counts]]);
    expect(value.doStreamCalls.every((request) => !("callGate" in request))).toBe(true);
  });

  it("拒绝不支持的载体，不能自动转为未受控的旧执行", async () => {
    const gate = meter();
    const doGenerate = vi.fn(async () => reply);
    const value = { specificationVersion: "v2", modelId: "m", provider: "p", supportedUrls: {}, doGenerate };
    const outcome = await execute("single", value, gate);
    expect(outcome).toContainEqual(expect.objectContaining({ type: "error" }));
    expect(doGenerate).not.toHaveBeenCalled();
    expect(gate.begin).not.toHaveBeenCalled();
  });

  it("请求预检失败或提前取消都不登记", async () => {
    const gate = meter();
    const value = new MockLanguageModelV3();
    await eventsFor(carrier(value, gate), AbortSignal.abort());
    await eventsFor({ ...carrier(value, gate), capabilities: { inputText: false } });
    expect(gate.begin).not.toHaveBeenCalled();
    expect(value.doStreamCalls).toHaveLength(0);
  });

  it("准备输入后不能因外部对象改写而绕过本次门禁", async () => {
    const gate = meter();
    gate.begin.mockRejectedValue(unavailable());
    const value = new MockLanguageModelV3({ doStream: makeStream() });
    const model = carrier(value, gate);
    const pending = eventsFor(model);
    Reflect.deleteProperty(model, "callGate");
    const events = await pending;
    expect(events.some((event) => event.type === "error")).toBe(true);
    expect(value.doStreamCalls).toHaveLength(0);
  });

  it("损坏回执在实际调用前停止，仍能撤销已有登记", async () => {
    const gate = meter();
    gate.begin.mockResolvedValueOnce({ cancel: gate.cancel } as unknown as ModelCallReceipt);
    const value = new MockLanguageModelV3({ doStream: makeStream() });
    const events = await eventsFor(carrier(value, gate));
    expect(events.some((event) => event.type === "error")).toBe(true);
    expect(gate.cancel).toHaveBeenCalledOnce();
    expect(value.doStreamCalls).toHaveLength(0);
  });
});

describe("流式结算", () => {
  it("模型错误后仍给出完整终帧时保留真实用量，不能据此报告成功", async () => {
    const gate = meter();
    const value = new MockLanguageModelV3({ doStream: makeStream([
      { type: "error", error: new Error("Rejected response") },
      { type: "finish", finishReason: { unified: "error", raw: "error" }, usage },
    ]) });
    const events = await eventsFor(carrier(value, gate));
    expect(events.some((event) => event.type === "error")).toBe(true);
    expect(gate.finish).toHaveBeenCalledExactlyOnceWith(counts);
  });

  it.each(["missing", "partial", "error", "throw", "duplicate"])("终帧 %s 确保只结一次", async (mode) => {
    const gate = meter();
    const partial = { ...usage, outputTokens: { ...usage.outputTokens, total: undefined } };
    const value = new MockLanguageModelV3({ doStream: mode === "throw"
      ? { stream: new ReadableStream<Part>({ pull() { throw new Error("interrupted"); } }) }
      : makeStream(mode === "missing" ? text : mode === "partial" ? [...text, { ...finish, usage: partial }]
        : mode === "error" ? [{ type: "error", error: new Error("failure") }] : [...text, finish, finish]) });
    await eventsFor(carrier(value, gate));
    expect(gate.finish).toHaveBeenCalledOnce();
    expect(gate.cancel).not.toHaveBeenCalled();
    const observed = gate.finish.mock.calls[0][0];
    if (mode === "duplicate") expect(observed).toEqual(counts);
    else if (mode === "partial") expect(observed?.outputTokens).toBeUndefined();
    else expect(observed).toBeUndefined();
  });

  it("终帧与随后停止不能重复结清，且不遗留中止监听", async () => {
    const controller = new AbortController();
    const gate = meter();
    gate.finish.mockImplementationOnce(async () => { controller.abort(); });
    const value = new MockLanguageModelV3({ doStream: makeStream() });
    await eventsFor(carrier(value, gate), controller.signal);
    expect(gate.finish).toHaveBeenCalledExactlyOnceWith(counts);
    expect(getEventListeners(controller.signal, "abort")).toHaveLength(0);
  });
});

describe.each([false, true])("独立缓存计量（流式 %s）", streaming => {
  it.each(["controlled", "free", "absent"])("临时失败后重试和重复的终帧按实际派发次数记录（%s）", async variant => {
    const gate = meter();
    if (variant === "free") gate.begin.mockResolvedValue(undefined);
    let attempt = 0;
    const send = () => { if (++attempt === 1) throw retryable(); };
    const value = new MockLanguageModelV3({
      doGenerate: async () => { send(); return reply; },
      doStream: async () => { send(); return makeStream([...text, finish, finish]); },
    });
    const model = { ...carrier(value, gate, streaming), ...(variant === "absent" && { callGate: undefined }) };
    const observer = vi.fn();
    const events: HarnessStepEvent[] = [];
    for await (const event of streamOneHarnessStep({ ...prompt, model, onCacheReport: observer })) events.push(event);
    expect(attempt).toBe(2);
    expect(observer.mock.calls).toEqual([
      [{ status: "missing" }],
      [{ status: "reported", inputTokens: 12, cachedInputTokens: 3 }],
    ]);
    expect(events.at(-1)).toMatchObject({ type: "finish", metadata: { usage: counts } });
    expect(gate.finish).toHaveBeenCalledTimes(variant === "controlled" ? 2 : 0);
  });

  it("预先拒绝不计入次数，观察方异常不能更改结算", async () => {
    const gate = meter();
    gate.begin.mockRejectedValueOnce(unavailable());
    const value = new MockLanguageModelV3({ doGenerate: reply, doStream: makeStream() });
    const model = carrier(value, gate, streaming);
    const observer = vi.fn(() => { throw new Error("ignore"); });
    const events: HarnessStepEvent[] = [];
    const ask = async () => {
      for await (const event of streamOneHarnessStep({ ...prompt, model, onCacheReport: observer })) events.push(event);
    };
    await ask();
    expect(observer).not.toHaveBeenCalled();
    expect(gate.finish).not.toHaveBeenCalled();
    await ask();
    expect(observer).toHaveBeenCalledTimes(1);
    expect(gate.finish).toHaveBeenCalledExactlyOnceWith(counts);
    expect(events.at(-1)?.type).toBe("finish");
  });
});

it("无预算回执的流式请求实际已发出但没有终帧，单次计入缺报", async () => {
  const gate = meter();
  gate.begin.mockResolvedValue(undefined);
  const value = new MockLanguageModelV3({ doStream: makeStream(text) });
  const model = carrier(value, gate);
  const observer = vi.fn();
  const events: HarnessStepEvent[] = [];
  for await (const event of streamOneHarnessStep({ ...prompt, model, onCacheReport: observer })) events.push(event);
  expect(observer).toHaveBeenCalledExactlyOnceWith({ status: "missing" });
  expect(gate.finish).not.toHaveBeenCalled();
});

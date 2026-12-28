import type { LanguageModelV3Content, LanguageModelV3StreamPart } from "@ai-sdk/provider";
import type { Message, ProviderModel } from "@innocenceharness/harness-providers";
import { convertArrayToReadableStream, MockLanguageModelV3 } from "ai/test";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { createStructuredOutputPort, streamOneHarnessStep, type HarnessStepEvent, type StreamOneHarnessStepRequest } from "../src/index";

const usage = {
  inputTokens: { total: 3, noCache: 3, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 2, text: 1, reasoning: 1 },
};
const finishReason = { unified: "stop", raw: "stop" } as const;
const response = { id: "sample-response" };
const tool = { name: "Lookup", description: "Read context", parameters: { type: "object" } };
const markup = "<tool_call><function=Lookup><parameter=key>value</parameter></function></tool_call>";
const nativeCall = { type: "tool-call", toolCallId: "request", toolName: "Lookup", input: '{"key":"value"}' } as const;
const generatedFile = { type: "file", mediaType: "image/png", data: "QUJD" } as const;
const reply = (content: LanguageModelV3Content[]) => ({ content, response, usage, warnings: [], finishReason });
const stream = (parts: LanguageModelV3StreamPart[]) => ({
  stream: convertArrayToReadableStream<LanguageModelV3StreamPart>([
    { type: "stream-start", warnings: [] }, ...parts, { type: "finish", finishReason, usage },
  ]),
});
const basic: Message[] = [{ role: "user", parts: [{ type: "text", text: "Test" }] }];
const request = (value: MockLanguageModelV3, capabilities: ProviderModel["capabilities"] = {}): StreamOneHarnessStepRequest => ({
  model: { providerId: "local", modelId: "sample", value, capabilities },
  messages: basic, tools: [], system: "", maxRetries: 0,
});
async function collect(input: StreamOneHarnessStepRequest) {
  const events: HarnessStepEvent[] = [];
  for await (const event of streamOneHarnessStep(input)) events.push(event);
  return events;
}

describe("单次生成和流式请求共用能力声明", () => {
  it("关闭流式时保留原始输出顺序、工具参数、用量和响应标识", async () => {
    const value = new MockLanguageModelV3({ doGenerate: {
      ...reply([{ type: "reasoning", text: "Plan" }, { type: "text", text: "Hello" }, nativeCall]),
      finishReason: { unified: "tool-calls", raw: "tool-calls" },
    } });
    const input = request(value, { streaming: false });
    input.model = { ...input.model, requestOptions: { temperature: 0, maxTokens: 39 } };
    input.tools = [tool];
    expect(await collect(input)).toEqual([
      { type: "reasoning", text: "Plan" }, { type: "text", text: "Hello" },
      { type: "toolCall", id: "request", toolName: "Lookup", args: { key: "value" } },
      { type: "usage", usage: expect.objectContaining({ inputTokens: 3, outputTokens: 2 }) },
      { type: "finish", metadata: {
        providerId: "local", modelId: "sample", responseId: "sample-response", finishReason: "tool-calls",
        usage: expect.objectContaining({ cachedInputTokens: 0, reasoningTokens: 1, totalTokens: 5 }),
      } },
    ]);
    expect(value.doStreamCalls).toHaveLength(0);
    expect(value.doGenerateCalls).toHaveLength(1);
    expect(value.doGenerateCalls[0]).toMatchObject({ temperature: 0, maxOutputTokens: 39 });
  });

  it("非流式仍可恢复文本标记，关闭工具后仅保留原文并撤下历史协议字段", async () => {
    const value = new MockLanguageModelV3({ doGenerate: reply([{ type: "text", text: markup }]) });
    const enabled = request(value, { streaming: false });
    expect(await collect({ ...enabled, tools: [tool] })).toContainEqual(expect.objectContaining({ type: "toolCall" }));
    const messages: Message[] = [
      ...basic,
      { role: "assistant", parts: [{ type: "toolCall", id: "a", toolName: "Lookup", args: {} }] },
      { role: "user", parts: [{ type: "toolResult", toolCallId: "a", content: "recorded result" }] },
    ];
    const events = await collect({ ...request(value, { tools: false, streaming: false }), messages, tools: [tool] });
    expect(events).toContainEqual({ type: "text", text: markup });
    expect(events.some((event) => event.type === "toolCall")).toBe(false);
    expect(value.doGenerateCalls[1]!.tools).toBeUndefined();
    const prompt = JSON.stringify(value.doGenerateCalls[1]!.prompt);
    expect(prompt).toContain("recorded result");
    expect(prompt).not.toMatch(/"type":"tool-(call|result)"/);
  });

  it("关闭工具后原样传递跨帧标记，未知能力仍沿用原有协议", async () => {
    const parts: LanguageModelV3StreamPart[] = [
      { type: "text-start", id: "t" },
      { type: "text-delta", id: "t", delta: markup.slice(0, 4) },
      { type: "text-delta", id: "t", delta: markup.slice(4) },
      { type: "text-end", id: "t" },
    ];
    const value = new MockLanguageModelV3({ doStream: async () => stream(parts) });
    const disabled = await collect({ ...request(value, { tools: false }), tools: [tool] });
    expect(disabled.filter((event) => event.type === "text").map((event) => event.text).join("")).toBe(markup);
    expect(disabled.some((event) => event.type === "toolCall")).toBe(false);
    const unknown = await collect({ ...request(value, { tools: "unknown", streaming: "unknown" }), tools: [tool] });
    expect(unknown).toContainEqual(expect.objectContaining({ type: "toolCall", toolName: "Lookup" }));
  });

  it.each([true, false])("禁用工具阻断原生调用，拒绝静默忽略媒体输出，流式 %s", async (streaming) => {
    for (const part of [nativeCall, generatedFile]) {
      const value = new MockLanguageModelV3({ doGenerate: reply([part]), doStream: stream([part]) });
      const events = await collect({ ...request(value, { tools: false, streaming }), tools: [tool] });
      expect(events).toContainEqual(expect.objectContaining({ type: "error" }));
      expect(events.some((event) => event.type === "toolCall" || event.type === "toolResult")).toBe(false);
      expect(events.some((event) => event.type === "finish" && event.metadata.finishReason === "stop")).toBe(false);
      expect((value.doGenerateCalls[0] ?? value.doStreamCalls[0])?.tools).toBeUndefined();
    }
  });

  it("禁用系统消息时将完整指令前置，混合附件和工具图片按本次能力降级", async () => {
    const ref = { key: "sha256:" + "a".repeat(64), byteLength: 3, mediaType: "image/png", estimatedTokens: 90 };
    const messages: Message[] = [
      { role: "user", parts: [
        { type: "text", text: "Before" },
        { type: "attachment", name: "item.png", source: ref, representations: [{ kind: "image", content: ref }] },
        { type: "text", text: "After" },
      ] },
      { role: "assistant", parts: [
        { type: "toolCall", id: "a", toolName: "Lookup", args: {} }, { type: "toolCall", id: "b", toolName: "Lookup", args: {} },
      ] },
      { role: "user", parts: [
        { type: "toolResult", toolCallId: "a", content: "old", images: [{ mediaType: "image/png", data: "QUJD" }] },
        { type: "toolResult", toolCallId: "b", content: "new", previewRef: ref },
      ] },
    ];
    const original = structuredClone(messages);
    const value = new MockLanguageModelV3({ doStream: stream([]) });
    const input = request(value, { inputImage: false, systemMessage: false });
    const resolveAttachment = vi.fn(async () => [{ type: "image" as const, mediaType: "image/png", image: "QUJD" }]);
    await collect({ ...input, messages, system: "Keep all instructions.", resolveAttachment });
    const prompt = value.doStreamCalls[0]!.prompt;
    expect(prompt[0].role).toBe("user");
    expect(JSON.stringify(prompt)).toMatch(/Keep all instructions\..*Before.*item\.png.*After.*old.*new.*tool call a.*tool call b/);
    expect(JSON.stringify(prompt)).not.toMatch(/"role":"system"|"type":"image"|QUJD/);
    expect(messages).toEqual(original);
  });

  it("解析器使用请求捕获的图片能力，按图像估值计量而非编码长度", async () => {
    const ref = { key: "sha256:" + "a".repeat(64), byteLength: 300, mediaType: "image/png", estimatedTokens: 7 };
    const messages: Message[] = [{ role: "user", parts: [
      { type: "attachment", name: "item.png", source: ref, representations: [{ kind: "image", content: ref }] },
    ] }];
    const resolveAttachment = vi.fn(async () => [{ type: "image" as const, mediaType: "image/png", image: "QUJD".repeat(100) }]);
    const value = new MockLanguageModelV3({ doGenerate: reply([{ type: "text", text: "ok" }]) });
    const input = request(value, { streaming: false, inputImage: true });
    input.model = { ...input.model, requestOptions: { contextWindow: 15, maxInput: 7 } };
    await collect({ ...input, messages, resolveAttachment });
    expect(resolveAttachment).toHaveBeenCalledWith(messages[0].parts[0], true);
    expect(value.doGenerateCalls[0]?.maxOutputTokens).toBe(8);
  });

  it.each([true, false])("工具内联图没有估值时按可见性计入窗口，允许图片 %s", async (inputImage) => {
    const value = new MockLanguageModelV3({ doGenerate: reply([{ type: "text", text: "ok" }]) });
    const input = request(value, { streaming: false, inputImage });
    const messages: Message[] = [
      { role: "assistant", parts: [{ type: "toolCall", id: "a", toolName: "Lookup", args: {} }] },
      { role: "user", parts: [{ type: "toolResult", toolCallId: "a", content: "sample",
        images: [{ mediaType: "image/png", data: "QUJD" }] }] },
    ];
    input.model = { ...input.model, requestOptions: { contextWindow: 1024, maxInput: 240 } };
    const result = await collect({ ...input, messages });
    expect(result.some((part) => part.type === "error")).toBe(inputImage);
    expect(value.doGenerateCalls.length).toBe(inputImage ? 0 : 1);
  });

  it("没有文字输入或输出能力时不发请求", async () => {
    const value = new MockLanguageModelV3({ doStream: stream([]) });
    const unsupported: ProviderModel["capabilities"][] = [{ inputText: false }, { outputText: false }];
    for (const capabilities of unsupported) {
      expect(await collect(request(value, capabilities))).toMatchObject([{ type: "error" }]);
    }
    expect(value.doStreamCalls).toHaveLength(0);
  });

  it.each([true, false])("窗口收紧输出，超限和工具额外开销在调用前被拒绝，流式 %s", async (streaming) => {
    const value = new MockLanguageModelV3({ doGenerate: reply([{ type: "text", text: "ok" }]), doStream: stream([]) });
    const input = request(value, { streaming });
    input.system = "Test";
    input.model = { ...input.model, requestOptions: { contextWindow: 12, maxInput: 2, maxTokens: 11 } };
    await collect(input);
    const calls = streaming ? value.doStreamCalls : value.doGenerateCalls;
    expect(calls[0]?.maxOutputTokens).toBe(10);
    expect(await collect({ ...input, tools: [tool] })).toMatchObject([{ type: "error" }]);
    expect(await collect({ ...input, system: "中文提示超额" })).toMatchObject([{ type: "error" }]);
    expect(calls).toHaveLength(1);
  });

  it("非流式请求保留取消语义，忽略中止后的结果", async () => {
    const controller = new AbortController();
    const value = new MockLanguageModelV3({ doGenerate: async () => {
      controller.abort();
      return reply([{ type: "text", text: "late" }]);
    } });
    const input = { ...request(value, { streaming: false }), signal: controller.signal };
    expect(await collect(input)).toEqual([{ type: "abort" }]);
    expect(await collect(input)).toEqual([{ type: "abort" }]);
    expect(value.doGenerateCalls).toHaveLength(1);
  });

  it("收取首段内容后取消时，不再报告正常结束或发出待转换调用", async () => {
    const value = new MockLanguageModelV3({ doGenerate: reply([{ type: "text", text: "once" }]) });
    const controller = new AbortController();
    const events = streamOneHarnessStep({ ...request(value, { streaming: false }), signal: controller.signal });
    expect((await events.next()).value).toEqual({ type: "text", text: "once" });
    controller.abort();
    expect((await events.next()).value).toEqual({ type: "abort" });
    expect((await events.next()).done).toBe(true);
  });

  it("保留更小输出上限，并在可用输出空间为零时拒绝调用", async () => {
    const value = new MockLanguageModelV3({ doGenerate: reply([{ type: "text", text: "ok" }]) });
    const input = request(value, { streaming: false });
    input.model = { ...input.model, requestOptions: { maxTokens: 4, contextWindow: 8 } };
    await collect(input);
    expect(value.doGenerateCalls[0]?.maxOutputTokens).toBe(4);
    expect(await collect({ ...input, system: "七个汉字测试用" })).toMatchObject([{ type: "error" }]);
    expect(value.doGenerateCalls).toHaveLength(1);
  });
});

describe("配置在结构化响应和错误边界生效", () => {
  const privateText = "sensitive-parameter-fixture";
  const customParameters = { extra: { sample: privateText } };
  const schema = z.object({ answer: z.string() });
  const warning = { type: "other", message: privateText } as const;

  it.each([true, false])("自定义参数不进入错误和日志，内存回调仍能分类，流式 %s", async (streaming) => {
    const error = Object.assign(new Error(privateText), { statusCode: 401 });
    const value = new MockLanguageModelV3({
      doGenerate: async () => { throw error; },
      doStream: async () => ({ stream: convertArrayToReadableStream<LanguageModelV3StreamPart>([
        { type: "stream-start", warnings: [warning] }, { type: "error", error },
      ]) }),
    });
    const input = request(value, { streaming });
    input.model = { ...input.model, requestOptions: { customParameters } };
    const onError = vi.fn();
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      const events = await collect(input);
      expect(events).toContainEqual({ type: "error", error: { message: "Model request failed" } });
      expect(JSON.stringify(events)).not.toContain(privateText);
      expect(log).not.toHaveBeenCalled();
      expect(warn).not.toHaveBeenCalled();
      await collect({ ...input, onError });
      expect(onError).toHaveBeenCalledWith(error);
    } finally {
      log.mockRestore();
      warn.mockRestore();
    }
  });

  it("结构化请求共用系统消息替代、实际输出上限和模型选项", async () => {
    const value = new MockLanguageModelV3({ doGenerate: reply([{ type: "text", text: '{"answer":"ok"}' }]) });
    const input = request(value, { systemMessage: false });
    input.model = { ...input.model, requestOptions: { maxTokens: 900, contextWindow: 950, temperature: 0 } };
    const result = await createStructuredOutputPort().generate({ ...input, system: "Keep instructions.", schema });
    expect(result.object.answer).toBe("ok");
    const call = value.doGenerateCalls[0]!;
    expect(call.temperature).toBe(0);
    expect(call.maxOutputTokens).toBeLessThan(900);
    expect(call.prompt[0].role).toBe("user");
    expect(JSON.stringify(call.prompt)).toMatch(/Keep instructions\..*Output format requirement.*Test/);
    expect(JSON.stringify(call.prompt)).not.toContain('"role":"system"');
    const tooSmall = { ...input.model, requestOptions: { maxInput: 1 } };
    const port = createStructuredOutputPort();
    await expect(port.generate({ ...input, model: tooSmall, schema })).rejects.toMatchObject({ code: "generation-failed" });
    await expect(port.generate({ ...request(value, { outputText: false }), schema })).rejects.toMatchObject({
      code: "provider-unsupported",
    });
    expect(value.doGenerateCalls).toHaveLength(1);
  });

  it("结构化请求不泄露异常、原因链或警告中的自定义参数", async () => {
    const value = new MockLanguageModelV3({ doGenerate: {
      ...reply([{ type: "text", text: privateText }]), warnings: [warning],
    } });
    const input = request(value);
    const model = { ...input.model, requestOptions: { customParameters } };
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      const result = createStructuredOutputPort().generate({ ...input, model, schema });
      await expect(result).rejects.toMatchObject({ code: "invalid-json", message: "Structured output was not valid JSON" });
      await expect(result).rejects.not.toHaveProperty("cause");
      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });

  it("混合文件与合法对象不能被静默截成单一文本对象", async () => {
    const value = new MockLanguageModelV3({ doGenerate: reply([{ type: "text", text: '{"answer":"ok"}' }, generatedFile]) });
    await expect(createStructuredOutputPort().generate({ ...request(value), schema }))
      .rejects.toMatchObject({ code: "generation-failed", message: expect.stringContaining("non-text") });
  });
});

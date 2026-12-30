import { convertArrayToReadableStream, MockLanguageModelV3 } from "ai/test";
import { describe, expect, it } from "vitest";
import { Context } from "@innocenceharness/kernel";
import { PermissionEngine } from "@innocenceharness/harness-permissions";
import { ContextManager, textMessage, type HarnessEvent, type Message } from "@innocenceharness/harness-session";
import { ToolsPlugin } from "@innocenceharness/harness-tools";
import { runLoop } from "../src";

const usage = {
  inputTokens: { total: 4, noCache: 4, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 1, text: 1, reasoning: 0 },
};
const tool = { type: "tool-call", toolCallId: "a", toolName: "Read", input: "{}" } as const;
const longHistory = () => [textMessage("user", "x".repeat(6300)), textMessage("assistant", "old")];

async function run(value: MockLanguageModelV3, options: {
  history?: Message[];
  capabilities?: Record<string, boolean>;
  reasoningTokenBudget?: number;
} = {}) {
  const ctx = new Context();
  const history = options.history ?? longHistory();
  const before = [...history];
  const events: HarnessEvent[] = [];
  const requestOptions = options.history
    ? { maxInput: 512, contextWindow: 1024, maxTokens: 256 }
    : { contextWindow: 520, maxTokens: 200, reasoningTokenBudget: options.reasoningTokenBudget };
  const provider = {
    id: "local",
    model: {
      providerId: "local", modelId: "sample", value, requestOptions,
      capabilities: { streaming: false, ...options.capabilities },
    },
    async *chat(): AsyncGenerator<never> { throw new Error("Unexpected fallback"); },
  };
  try {
    await ctx.plugin(ToolsPlugin);
    const result = await runLoop(history, textMessage("user", "Continue"), {
      provider, tools: ctx.tools, permission: new PermissionEngine({ mode: "auto", decider: { ask: async () => "deny" } }),
      systemPrompt: "Test", workspaceRoot: "/tmp", compactor: new ContextManager({ keepRecent: 1 }),
      onEvent: (event) => events.push(event),
    });
    return { result, history, before, events };
  } finally {
    await ctx.fiber.dispose();
  }
}

const reply = (reason: "stop" | "length" | "content-filter" | "other", withTool = false) => ({
  content: [{ type: "text" as const, text: "X" }, ...(withTool ? [tool] : [])], usage, warnings: [],
  finishReason: { unified: reason, raw: reason === "content-filter" ? "content_filter" : reason },
});

describe("压缩请求的完成条件", () => {
  it("摘要截断且主请求超限时保留摘要的计量身份，不沿用响应编号或结束原因", async () => {
    const model = new MockLanguageModelV3({ doGenerate: {
      ...reply("length"), content: [], response: { id: "summary-only" },
    } });
    const { result, events } = await run(model);
    expect(model.doGenerateCalls).toHaveLength(1);
    expect(result.stepMetadata).toHaveLength(0);
    expect(result.completion).toMatchObject({
      providerId: "local", modelId: "sample", finishReason: "error", aborted: false,
      usage: { inputTokens: 4, outputTokens: 1 },
    });
    expect(result.completion).not.toHaveProperty("usageIncomplete");
    expect(result.completion).not.toHaveProperty("responseId");
    expect(events).toContainEqual({ type: "done", turns: 1, completion: result.completion });
    expect(events.some((event) => event.type === "contextUsage")).toBe(false);
  });

  it.each(["length", "content-filter", "other"] as const)("摘要返回 %s 时拒绝替换原始内容", async (reason) => {
    const model = new MockLanguageModelV3({ doGenerate: reply(reason) });
    const { history, before, result, events } = await run(model);
    expect(history.slice(0, before.length)).toEqual(before);
    expect(result.completion.finishReason).toBe("error");
    expect(events.some((event) => event.type === "compaction")).toBe(false);
    expect(model.doGenerateCalls).toHaveLength(1);
  });

  it("流式摘要缺结束帧时保留完整历史", async () => {
    const model = new MockLanguageModelV3({ doStream: async () => ({
      stream: convertArrayToReadableStream([
        { type: "stream-start" as const, warnings: [] },
        { type: "text-start" as const, id: "t" },
        { type: "text-delta" as const, id: "t", delta: "X" },
        { type: "text-end" as const, id: "t" },
      ]),
    }) });
    const { history, before, events } = await run(model, { capabilities: { streaming: true } });
    expect(history.slice(0, before.length)).toEqual(before);
    expect(events.some((event) => event.type === "compaction")).toBe(false);
    expect(model.doStreamCalls).toHaveLength(1);
  });

  it.each([true, false])("摘要中出现工具调用时即便正常结束也拒绝采纳，模型工具开关 %s", async (tools) => {
    const model = new MockLanguageModelV3({ doGenerate: reply("stop", true) });
    const { history, before, events } = await run(model, { capabilities: { tools } });
    expect(history.slice(0, before.length)).toEqual(before);
    expect(events.some((event) => event.type === "compaction" || event.type === "toolCall")).toBe(false);
    expect(model.doGenerateCalls).toHaveLength(1);
  });

  it.each([undefined, 60])("每段摘要为正文单独预留 15%% 的窗口，另计思考预算 %s", async (reasoningTokenBudget) => {
    const model = new MockLanguageModelV3({ doGenerate: reply("stop") });
    const { result, events } = await run(model, { reasoningTokenBudget });
    const summaries = model.doGenerateCalls.slice(0, -1);
    expect(summaries.length).toBeGreaterThan(1);
    for (const call of summaries) {
      expect(call.maxOutputTokens).toBeGreaterThanOrEqual(78 + (reasoningTokenBudget ?? 0));
      expect(call.maxOutputTokens).toBeLessThanOrEqual(200);
    }
    expect(events).toContainEqual({ type: "compaction", removedMessages: 2 });
    expect(result.finalText).toBe("X");
  });
});

const image = { key: "sha256:" + "a".repeat(64), mediaType: "image/png", byteLength: 8, estimatedTokens: 2048 };
const pictures: Message[] = [
  { role: "user", parts: [{
    type: "attachment", name: "a.png", source: image, representations: [{ kind: "image", content: image }],
  }] },
  { role: "assistant", parts: [{ type: "toolCall", toolName: "Read", id: "a", args: {} }] },
  { role: "user", parts: [{ type: "toolResult", toolCallId: "a", content: "Saved", previewRef: image }] },
];

it("切换到无视觉模型时旧附件与工具图片只按说明文字计费", async () => {
  const model = new MockLanguageModelV3({ doGenerate: reply("stop") });
  const { result, events } = await run(model, { history: [...pictures], capabilities: { inputImage: false } });
  expect(result.finalText).toBe("X");
  expect(events.some((event) => event.type === "compaction")).toBe(false);
  expect(model.doGenerateCalls).toHaveLength(1);
  const prompt = JSON.stringify(model.doGenerateCalls[0]!.prompt);
  expect(prompt).toContain("a.png");
  expect(prompt).toContain("image input is disabled");
});

it("摘要保留后缀时不把省略的旧图片误当成像素开销", async () => {
  const model = new MockLanguageModelV3({ doGenerate: reply("stop") });
  const tail = [textMessage("user", "Read the image"), ...pictures];
  const { result, events, history } = await run(model, {
    history: [...longHistory(), ...tail], capabilities: { inputImage: false },
  });
  expect(result.finalText).toBe("X");
  expect(events).toContainEqual({ type: "compaction", removedMessages: 2 });
  expect(history.slice(1, 1 + tail.length)).toEqual(tail);
});

it("仅发出摘要时更新缓存计量，不把摘要当作上下文窗口占用", async () => {
  const model = new MockLanguageModelV3({ doGenerate: { ...reply("length"), content: [] } });
  const { events } = await run(model);
  expect(events.filter(event => event.type === "contextUsage")).toHaveLength(0);
  expect(events.filter(event => event.type === "cacheUsage")).toEqual([{
    type: "cacheUsage", cache: {
      inputTokens: 4, cachedInputTokens: 0, coverage: { version: 1, requests: 1, reported: 1 },
    },
  }]);
});

it("分段摘要和主请求各算一次，容量仅取主请求，费用仍用全部输入", async () => {
  const model = new MockLanguageModelV3({ doGenerate: async ({ prompt }) => (
    prompt[0]?.content !== "Test" ? reply("stop") : { ...reply("stop"), usage: {
      ...usage, inputTokens: { total: 32, noCache: 8, cacheRead: 24, cacheWrite: 0 },
    } }
  ) });
  const { events, result } = await run(model);
  const calls = model.doGenerateCalls.length;
  expect(calls).toBeGreaterThan(2);
  const inputTokens = 4 * (calls - 1) + 32;
  expect(events.filter(e => e.type === "cacheUsage")).toHaveLength(0);
  expect(events.filter(e => e.type === "contextUsage")).toMatchObject([{
    snapshot: { inputTokens: 32, cache: {
      inputTokens, cachedInputTokens: 24, coverage: { version: 1, requests: calls, reported: calls },
    } },
  }]);
  expect(result.completion.usage).toMatchObject({ inputTokens, cachedInputTokens: 24 });
});

it("实际发出但脱离终帧的步骤只计一次缺报，发送前失败不计", async () => {
  const model = new MockLanguageModelV3({ doGenerate: async () => { throw new Error("Transport failed"); } });
  const { events } = await run(model, { history: [] });
  expect(model.doGenerateCalls).toHaveLength(1);
  expect(events.filter(e => e.type === "cacheUsage")).toEqual([{
    type: "cacheUsage", cache: {
      inputTokens: 0, cachedInputTokens: 0, coverage: { version: 1, requests: 1, reported: 0 },
    },
  }]);
  const skipped = await run(model, { history: [], capabilities: { inputText: false } });
  expect(skipped.events.filter(e => e.type === "cacheUsage")).toHaveLength(0);
  expect(model.doGenerateCalls).toHaveLength(1);
});

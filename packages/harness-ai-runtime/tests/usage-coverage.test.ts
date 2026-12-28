import { describe, expect, it } from "vitest";
import { createModelFactory, streamOneHarnessStep } from "../src/index";
import { toUsageMetadata } from "../src/metadata";

// 经过真实流式协议转换，捕获底层将缺失字段补零的行为。仅传输使用本地响应。
describe.each(["openai", "openai-compatible"] as const)("分步计数保真 %s", (protocol) => {
  async function collect(usage: Record<string, unknown>) {
    const chunks = [
      { choices: [{ index: 0, delta: { role: "assistant", content: "ok" }, finish_reason: null }] },
      { choices: [{ index: 0, delta: {}, finish_reason: "stop" }] },
      { choices: [], usage },
    ];
    const body = chunks.map((chunk) => "data: " + JSON.stringify({
      ...chunk, object: "chat.completion.chunk", id: "example", created: 1, model: "test",
    }) + "\n\n").join("") + "data: [DONE]\n\n";
    const model = createModelFactory().create({
      providerId: "fixture", modelId: "test", protocol, baseURL: "https://example.invalid/v1",
      credential: "fixture",
      fetchImpl: async () => new Response(body, { headers: { "content-type": "text/event-stream" } }),
    });
    const events = [];
    for await (const event of streamOneHarnessStep({
      model, system: "Reply briefly.", messages: [{ role: "user", parts: [{ type: "text", text: "Hi" }] }],
      tools: [], maxRetries: 0,
    })) events.push(event);
    expect(events.at(-1)?.type).toBe("finish");
    expect(JSON.stringify(events)).not.toMatch(/prompt_tokens|completion_tokens/);
    return events.flatMap((event) => event.type === "usage" ? [event.usage] :
      event.type === "finish" && event.metadata.usage ? [event.metadata.usage] : []);
  }

  it.each([
    [{ prompt_tokens: 500 }, "inputTokens", "outputTokens", 500],
    [{ completion_tokens: 100 }, "outputTokens", "inputTokens", 100],
    [{ prompt_tokens: null, completion_tokens: 0 }, "outputTokens", "inputTokens", 0],
  ] as const)("仅投影实际提供的用量 %#", async (input, supplied, absent, value) => {
    const reports = await collect(input);
    expect(reports).toHaveLength(2);
    for (const report of reports) {
      expect(report[supplied]).toBe(value);
      expect(report[absent]).toBeUndefined();
    }
  });

  it("保留显式双零，空对象不能被当作双零", async () => {
    const zero = await collect({ prompt_tokens: 0, completion_tokens: 0 });
    expect(zero.at(-1)).toMatchObject({ inputTokens: 0, outputTokens: 0 });
    const empty = await collect({});
    expect(empty).toEqual([]);
  });

  it("仅有总量或单侧计数时也保留实际总量", async () => {
    for (const usage of [{ total_tokens: 111 }, { prompt_tokens: 7, total_tokens: 111 }]) {
      const report = (await collect(usage)).at(-1);
      expect(report?.totalTokens).toBe(111);
      expect(report?.outputTokens).toBeUndefined();
    }
  });
});

it("按候选计数报告的协议也区分缺失输出和零输出，保留思考用量", () => {
  const normalized = {
    inputTokens: 4, outputTokens: 2, totalTokens: 6,
    inputTokenDetails: { cacheReadTokens: 0 }, outputTokenDetails: { reasoningTokens: 2 },
  };
  const raw = { promptTokenCount: 4, thoughtsTokenCount: 2 };
  const partial = toUsageMetadata({ ...normalized, raw }, "google");
  expect(partial).toMatchObject({ inputTokens: 4, reasoningTokens: 2 });
  expect(partial.outputTokens).toBeUndefined();
  expect(toUsageMetadata({ ...normalized, raw: { ...raw, candidatesTokenCount: 0 } }, "google").outputTokens).toBe(2);
});

describe("分开发送起始与结束用量的流式协议", () => {
  async function send(start?: object, end?: object) {
    const body = [
      ...(start ? [{ type: "message_start", message: { id: "test", model: "local", role: "assistant", usage: start } }] : []),
      { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
      { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "ok" } },
      { type: "content_block_stop", index: 0 },
      ...(end ? [{ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: end }] : []),
      { type: "message_stop" },
    ].map((chunk) => `event: ${chunk.type}\ndata: ${JSON.stringify(chunk)}\n\n`).join("");
    const model = createModelFactory().create({
      providerId: "fixture", modelId: "test", protocol: "anthropic", baseURL: "https://example.invalid/v1",
      credential: "fixture", fetchImpl: async () => new Response(body, { headers: { "content-type": "text/event-stream" } }),
    });
    const events = [];
    for await (const event of streamOneHarnessStep({
      model, system: "Reply briefly.", messages: [{ role: "user", parts: [{ type: "text", text: "Hi" }] }],
      tools: [], maxRetries: 0,
    })) events.push(event);
    expect(events.at(-1)?.type).toBe("finish");
    expect(JSON.stringify(events)).not.toMatch(/input_tokens|output_tokens|iterations/);
    return events.find((event) => event.type === "finish")?.metadata.usage;
  }

  it("不能将缺失或被截断的方向视为已确认的零", async () => {
    const input = await send({ input_tokens: 500 });
    expect(input?.inputTokens).toBe(500);
    expect(input?.outputTokens).toBeUndefined();
    const output = await send(undefined, { output_tokens: 100 });
    expect(output?.outputTokens).toBe(100);
    expect(output?.inputTokens).toBeUndefined();
    const truncated = await send({ input_tokens: 500, output_tokens: 1 });
    expect(truncated?.outputTokens).toBeUndefined();
    expect((await send({ input_tokens: 500, output_tokens: 0 }))?.outputTokens).toBeUndefined();
    expect(await send()).toBeUndefined();
  });

  it("区分真实零与缺失，缓存和分次生成沿用标准化合计", async () => {
    expect(await send({ input_tokens: 0 }, { output_tokens: 0 })).toMatchObject({ inputTokens: 0, outputTokens: 0 });
    expect(await send({ input_tokens: 250, cache_read_input_tokens: 250 }, { output_tokens: 100 }))
      .toMatchObject({ inputTokens: 500, cachedInputTokens: 250, outputTokens: 100 });
    expect(await send(undefined, { output_tokens: 5, iterations: [
      { type: "compaction", input_tokens: 60, output_tokens: 4 },
      { type: "message", input_tokens: 40, output_tokens: 5 },
    ] })).toMatchObject({ inputTokens: 100, outputTokens: 9 });
  });
});

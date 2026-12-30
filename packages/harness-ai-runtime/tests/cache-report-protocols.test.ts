import type { CacheReport } from "@innocenceharness/harness-context-meter";
import { describe, expect, it, vi } from "vitest";
import { createModelFactory, streamOneHarnessStep } from "../src";
import type { ProviderProtocol } from "../src/model-factory";

const protocols = ["openai", "openai-compatible", "responses", "anthropic", "google"] as const;
type Mode = "complete" | "truncated" | "duplicate" | "late" | "total" | "inputOnly" | "stale";

function response(protocol: ProviderProtocol, streaming: boolean, read: number | null | undefined, mode: Mode) {
  const stream = (chunks: unknown[]) => {
    if (mode === "duplicate") chunks.push(chunks.at(-1));
    const body = chunks.map(chunk => "data: " + JSON.stringify(chunk) + "\n\n").join("");
    return new Response(body, { headers: { "content-type": "text/event-stream" } });
  };
  const details = read === undefined ? undefined : { cached_tokens: read };
  const complete = mode !== "truncated";
  switch (protocol) {
    case "openai":
    case "openai-compatible": {
      const usage = mode === "total" ? { total_tokens: 1100 }
        : { prompt_tokens: 1000, completion_tokens: mode === "inputOnly" ? undefined : 100, prompt_tokens_details: details };
      const common = { id: "example", model: "model", created: 1 };
      const message = { role: "assistant", content: "Done." };
      if (streaming && mode === "stale") return stream([
        { ...common, choices: [{ index: 0, delta: message, finish_reason: null }], usage },
        { ...common, choices: [{ index: 0, delta: message, finish_reason: "stop" }] },
      ]);
      return streaming ? stream([
        { ...common, choices: [{ index: 0, delta: message, finish_reason: complete ? "stop" : null }] },
        { ...common, choices: [], usage },
      ]) : Response.json({ ...common, choices: [{ index: 0, message, finish_reason: "stop" }], usage });
    }
    case "responses": {
      const result = {
        id: "example", created_at: 1, model: "model",
        usage: { input_tokens: 1000, output_tokens: 100, input_tokens_details: details },
      };
      return streaming ? stream([
        { type: "response.created", response: result },
        ...(complete ? [{ type: "response.completed", response: result }] : []),
      ]) : Response.json({
        ...result, object: "response", status: "completed",
        output: [{ type: "message", id: "out", status: "completed", role: "assistant",
          content: [{ type: "output_text", text: "Done.", annotations: [] }] }],
      });
    }
    case "google": {
      const result = {
        modelVersion: "model",
        candidates: [{ index: 0, content: { role: "model", parts: [{ text: "Done." }] }, finishReason: complete ? "STOP" : undefined }],
        usageMetadata: mode === "total" ? { totalTokenCount: 1100 }
          : { promptTokenCount: 1000, candidatesTokenCount: mode === "inputOnly" ? undefined : 100, cachedContentTokenCount: read },
      };
      if (streaming && mode === "stale") return stream([
        { ...result, candidates: [{ ...result.candidates[0], finishReason: undefined }] },
        { ...result, usageMetadata: undefined },
      ]);
      return streaming ? stream([result]) : Response.json(result);
    }
    case "anthropic": {
      const usage = { input_tokens: 900 - (read ?? 0), cache_creation_input_tokens: 100, cache_read_input_tokens: read };
      const start = { ...usage, cache_read_input_tokens: mode === "late" ? undefined : read, output_tokens: 0 };
      const end = { output_tokens: 100, ...(mode === "late" ? { cache_read_input_tokens: read } : {}) };
      return streaming ? stream([
        { type: "message_start", message: { id: "test", model: "model", role: "assistant", usage: start } },
        { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
        { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Done." } },
        { type: "content_block_stop", index: 0 },
        ...(complete ? [{ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: end }] : []),
        { type: "message_stop" },
      ]) : Response.json({
        id: "test", type: "message", role: "assistant", model: "model",
        usage: { ...usage, ...end }, content: [{ type: "text", text: "Done." }], stop_reason: "end_turn",
      });
    }
  }
}

function fixture(protocol: ProviderProtocol, streaming: boolean, read: number | null | undefined, mode: Mode) {
  const fetchImpl = vi.fn<typeof fetch>(async () => response(protocol, streaming, read, mode));
  const model = createModelFactory().create({
    protocol, providerId: "example", modelId: "model", baseURL: "https://example.invalid/v1", credential: "fixture",
    capabilities: { streaming }, fetchImpl,
  });
  return { model, fetchImpl };
}

// 使用实际适配器，传输仅提供内存响应。原始计量不进入公开回执。
async function readReport(
  protocol: ProviderProtocol, streaming: boolean, read: number | null | undefined, mode: Mode = "complete",
  gate = true,
) {
  const { model, fetchImpl } = fixture(protocol, streaming, read, mode);
  const observer = vi.fn<(report: CacheReport) => void>();
  const finish = vi.fn(async () => {});
  const events = [];
  for await (const event of streamOneHarnessStep({
    model: gate ? { ...model, callGate: { begin: async () => ({ finish, cancel: async () => {} }) } } : model,
    system: "Answer.", tools: [], maxRetries: 0, onCacheReport: observer,
    messages: [{ role: "user", parts: [{ type: "text", text: "Report." }] }],
  })) events.push(event);
  expect(fetchImpl).toHaveBeenCalledOnce();
  expect(observer).toHaveBeenCalledOnce();
  expect(finish).toHaveBeenCalledTimes(gate ? 1 : 0);
  const usage = events.find(event => event.type === "finish")?.metadata.usage ?? {};
  return { cache: observer.mock.calls[0][0], usage, finish, events };
}

describe.each(protocols)("协议入口 %s", protocol => {
  it.each([false, true])("核对缺项、空值、明确零和读取，流式 %s", async streaming => {
    for (const read of [undefined, null, 0, 400]) {
      const { cache, usage } = await readReport(protocol, streaming, read);
      expect(cache).toStrictEqual(read == null ? { status: "missing" } :
        { status: "reported", inputTokens: 1000, cachedInputTokens: read });
      expect(usage).toMatchObject({ inputTokens: 1000, outputTokens: 100, totalTokens: 1100 });
      expect(usage.cachedInputTokens).toBe(read ?? undefined);
      expect(JSON.stringify([cache, usage])).not.toMatch(/cached_tokens|cachedContent|cache_creation|cache_read|prompt_tokens/);
    }
  });

  it.each([false, true])("核对异常值，流式 %s", async streaming => {
    for (const read of [-1, 0.5, 1001]) {
      const { cache } = await readReport(protocol, streaming, read);
      expect(cache).toEqual({ status: "invalid" });
    }
  });

  it("异常截断的中途计数不作真实终态", async () => {
    const { cache } = await readReport(protocol, true, 400, "truncated");
    expect(cache).toEqual({ status: "missing" });
  });

  it("重复终帧不重复产生用量或结算，缺报不作为零传递", async () => {
    for (const read of [0, 400, undefined]) {
      const { cache, events, finish, usage } = await readReport(protocol, true, read, "duplicate");
      expect(cache).toEqual(read === undefined ? { status: "missing" } :
        { status: "reported", inputTokens: 1000, cachedInputTokens: read });
      expect(events.filter(event => event.type === "usage")).toHaveLength(1);
      expect(events.filter(event => event.type === "finish")).toHaveLength(1);
      expect(usage.cachedInputTokens).toBe(read);
      expect(finish).toHaveBeenCalledWith(usage);
    }
  });
});

it("起始帧只提供缓存写入、结束帧补充缓存读取，以最终可信合计为准", async () => {
  expect((await readReport("anthropic", true, 400, "late")).cache)
    .toEqual({ status: "reported", inputTokens: 1000, cachedInputTokens: 400 });
});

it.each(["openai", "openai-compatible", "google"] as const)(
  "%s 仅返回总量时缓存分子和分母均未知，观察器不改变原来的受控用量语义", async protocol => {
    for (const streaming of [false, true]) {
      for (const gate of [false, true]) {
        const { cache, usage } = await readReport(protocol, streaming, undefined, "total", gate);
        expect(cache).toEqual({ status: "missing" });
        // 受控流若输出未被终帧计数覆盖，既有计费规则不允许沿用早先的合计。
        expect(usage.totalTokens).toBe(gate && streaming ? undefined : 1100);
        expect(usage.inputTokens).toBeUndefined();
        expect(usage.cachedInputTokens).toBeUndefined();
      }
    }
  },
);

it.each(["openai", "openai-compatible", "google"] as const)(
  "%s 终帧输入与读取完整即可核对缓存，缺输出仍不可计价，陈旧回报不采纳", async protocol => {
    for (const gate of [false, true]) {
      const measured = await readReport(protocol, true, 400, "inputOnly", gate);
      expect(measured.cache).toEqual({ status: "reported", inputTokens: 1000, cachedInputTokens: 400 });
      expect(measured.usage.outputTokens).toBeUndefined();
      const stale = await readReport(protocol, true, 400, "stale", gate);
      expect(stale.cache).toEqual({ status: "missing" });
    }
  },
);

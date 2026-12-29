import { describe, expect, it, vi } from "vitest";
import type { ModelCallReceipt } from "@innocenceharness/harness-providers";
import { createModelFactory, streamOneHarnessStep } from "../src";

const protocols = ["openai", "openai-compatible", "responses", "anthropic", "google"] as const;
type Protocol = typeof protocols[number];

function frames(chunks: unknown[]) {
  const wire = chunks.map((chunk) => "data: " + JSON.stringify(chunk) + "\n\n").join("");
  return new Response(wire, { headers: { "content-type": "text/event-stream" } });
}

function makeResponse(protocol: Protocol, stream: boolean, incomplete: boolean) {
  switch (protocol) {
    case "openai":
    case "openai-compatible": {
      const usage = { prompt_tokens: 1000, prompt_tokens_details: { cached_tokens: 400 },
        ...(!incomplete && { completion_tokens: 100 }) };
      const info = { id: "test", model: "m", created: 1 };
      return stream ? frames([
        { ...info, choices: [{ index: 0, delta: { role: "assistant", content: "OK" }, finish_reason: "stop" }] },
        { ...info, choices: [], usage },
      ]) : Response.json({ ...info, choices: [
        { index: 0, message: { role: "assistant", content: "OK" }, finish_reason: "stop" },
      ], usage });
    }
    case "responses": {
      const response = {
        id: "evt", created_at: 1, model: "m",
        ...(!incomplete && { usage: { input_tokens: 1000, input_tokens_details: { cached_tokens: 400 }, output_tokens: 100 } }),
      };
      return stream ? frames([
        { type: "response.created", response },
        ...(incomplete ? [] : [{ type: "response.completed", response }]),
      ]) : Response.json({
        ...response, object: "response", status: "completed",
        output: [{ type: "message", id: "out", status: "completed", role: "assistant",
          content: [{ type: "output_text", text: "OK", annotations: [] }] }],
      });
    }
    case "google": {
      const response = {
        modelVersion: "m", candidates: [{ index: 0, content: { role: "model", parts: [{ text: "OK" }] }, finishReason: "STOP" }],
        usageMetadata: { promptTokenCount: 1000, cachedContentTokenCount: 400, thoughtsTokenCount: 5,
          ...(!incomplete && { candidatesTokenCount: 95 }) },
      };
      return stream ? frames([response]) : Response.json(response);
    }
    case "anthropic": {
      const usage = { input_tokens: 600, cache_read_input_tokens: 400 };
      return stream ? frames([
        { type: "message_start", message: { id: "test", role: "assistant", model: "m", usage: { ...usage, output_tokens: 0 } } },
        { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
        { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "OK" } },
        { type: "content_block_stop", index: 0 },
        ...(!incomplete ? [{ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 100 } }] : []),
        { type: "message_stop" },
      ]) : Response.json({
        id: "test", type: "message", role: "assistant", model: "m", content: [{ type: "text", text: "OK" }],
        usage: { ...usage, ...(!incomplete && { output_tokens: 100 }) }, stop_reason: "end_turn",
      });
    }
  }
}

describe.each(protocols)("通过实际模型适配器核对 %s 回执", (protocol) => {
  it.each([true, false])("一次真实底层调用对应一次终态用量，缺少输出不能补零，streaming=%s", async (streaming) => {
    const finish = vi.fn<ModelCallReceipt["finish"]>().mockResolvedValue(undefined);
    const cancel = vi.fn<ModelCallReceipt["cancel"]>().mockResolvedValue(undefined);
    const begin = vi.fn(async () => ({ finish, cancel }));
    const fetchImpl = vi.fn<typeof fetch>().mockImplementationOnce(async () => makeResponse(protocol, streaming, false))
      .mockImplementationOnce(async () => makeResponse(protocol, streaming, true));
    const model = createModelFactory().create({
      protocol, credential: "fixture", modelId: "m", providerId: "name", baseURL: "https://fixture.invalid/v1",
      capabilities: { streaming }, fetchImpl,
    });
    for (let step = 0; step < 2; step++) {
      const events = [];
      for await (const event of streamOneHarnessStep({
        model: { ...model, callGate: { begin } }, system: "Answer.", tools: [], maxRetries: 0,
        messages: [{ role: "user", parts: [{ type: "text", text: "Hi." }] }],
      })) events.push(event);
      expect(fetchImpl).toHaveBeenCalledTimes(step + 1);
      expect(begin.mock.invocationCallOrder[step]).toBeLessThan(fetchImpl.mock.invocationCallOrder[step]);
      expect(finish.mock.invocationCallOrder[step]).toBeGreaterThan(fetchImpl.mock.invocationCallOrder[step]);
      const observed = finish.mock.calls[step][0];
      if (step === 0) {
        expect(observed).toMatchObject({ inputTokens: 1000, cachedInputTokens: 400, outputTokens: 100, totalTokens: 1100 });
        const final = events.find((event) => event.type === "finish");
        expect(final?.metadata.usage).toEqual(observed);
      } else expect(observed?.outputTokens).toBeUndefined();
      expect(String(fetchImpl.mock.calls[step][1]?.body)).not.toContain("callGate");
    }
    expect(finish).toHaveBeenCalledTimes(2);
    expect(begin).toHaveBeenCalledTimes(2);
    expect(cancel).not.toHaveBeenCalled();
    expect(JSON.stringify(finish.mock.calls)).not.toMatch(/raw|input_tokens|promptTokenCount/);
  });
});

it.each(["openai", "openai-compatible", "google"] as const)(
  "%s 中途已有累计用量但连接在终止原因之前关闭，不得用中途值结清后续额度",
  async (protocol) => {
    const partial = protocol === "google" ? {
      candidates: [{ index: 0, content: { role: "model", parts: [{ text: "Partial" }] } }],
      usageMetadata: { promptTokenCount: 1000, candidatesTokenCount: 1 },
    } : {
      id: "test", model: "m", created: 1,
      choices: [{ index: 0, delta: { role: "assistant", content: "Partial" }, finish_reason: null }],
      usage: { prompt_tokens: 1000, completion_tokens: 1 },
    };
    const fetchImpl = vi.fn<typeof fetch>(async () => frames([partial]));
    let unresolved = false;
    const finish = vi.fn<ModelCallReceipt["finish"]>(async (counts) => { unresolved = counts?.outputTokens === undefined; });
    const begin = vi.fn(async () => {
      if (unresolved) throw new Error("Unconfirmed usage");
      return { finish, cancel: async () => {} };
    });
    const model = createModelFactory().create({
      protocol, credential: "fixture", modelId: "m", providerId: "service", baseURL: "https://fixture.invalid/v1", fetchImpl,
    });
    for (let i = 0; i < 2; i++) {
      const events = [];
      for await (const event of streamOneHarnessStep({
        model: { ...model, callGate: { begin } }, system: "Answer.", tools: [], maxRetries: 0,
        messages: [{ role: "user", parts: [{ type: "text", text: "Hi." }] }],
      })) events.push(event);
      expect(events.find((e) => e.type === "finish")?.metadata.usage?.outputTokens).toBeUndefined();
    }
    expect(unresolved).toBe(true);
    expect(begin).toHaveBeenCalledTimes(2);
    expect(fetchImpl).toHaveBeenCalledOnce();
    expect(finish).toHaveBeenCalledOnce();
  },
);

const cumulative = ["openai", "openai-compatible", "google"] as const;
type Cumulative = typeof cumulative[number];
type Delta = "text" | "tool" | "thinking" | "empty" | "none";

function frame(protocol: Cumulative, change: Delta, stop: boolean, output?: number) {
  if (protocol === "google") {
    const part = change === "tool" ? { functionCall: { name: "review", args: {} } }
      : { text: change === "empty" ? "" : "next", ...(change === "thinking" && { thought: true }) };
    return {
      candidates: change === "none" ? [] : [
        { index: 0, content: { role: "model", parts: [part] }, ...(stop && { finishReason: "STOP" }) },
      ],
      ...(output !== undefined && { usageMetadata: { promptTokenCount: 1000, candidatesTokenCount: output } }),
    };
  }
  const delta = change === "tool"
    ? { tool_calls: [{ index: 0, id: "tool", type: "function", function: { name: "review", arguments: "{}" } }] }
    : change === "thinking" ? { reasoning_content: "more" } : { content: change === "empty" ? "" : "next" };
  return {
    id: "reply", model: "m", created: 1,
    choices: change === "none" ? [] : [{ index: 0, delta, finish_reason: stop ? "stop" : null }],
    ...(output !== undefined && { usage: { prompt_tokens: 1000, completion_tokens: output } }),
  };
}

async function observe(protocol: Cumulative, chunks: unknown[], gate: "active" | "disabled" | "absent" = "active") {
  const fetchImpl = vi.fn<typeof fetch>(async () => frames(chunks));
  const carrier = createModelFactory().create({
    protocol, credential: "fixture", modelId: "m", providerId: "service", baseURL: "https://fixture.invalid/v1", fetchImpl,
  });
  const finish = vi.fn<ModelCallReceipt["finish"]>().mockResolvedValue(undefined);
  const begin = vi.fn(async () => {
    if (gate === "disabled") return;
    if (finish.mock.calls.length && finish.mock.calls[0][0]?.outputTokens === undefined) throw new Error("Unknown");
    return { finish, cancel: async () => {} };
  });
  const run = async () => {
    const events = [];
    for await (const event of streamOneHarnessStep({
      model: gate === "absent" ? carrier : { ...carrier, callGate: { begin } },
      system: "Answer.", tools: [{ name: "review", description: "Review changes.", parameters: { type: "object" } }],
      maxRetries: 0, messages: [{ role: "user", parts: [{ type: "text", text: "Hi." }] }],
    })) events.push(event);
    return events;
  };
  const events = await run();
  const final = events.find((event) => event.type === "finish")?.metadata.usage;
  const usage = events.find((event) => event.type === "usage")?.usage;
  return { events, run, final, usage, fetchImpl, finish };
}

describe.each(cumulative)("%s 流式累计值的覆盖范围", (protocol) => {
  it.each(["text", "tool", "thinking"] as const)("用量之后还有 %s，末帧未更新用量，禁止再次发送", async (part) => {
    const result = await observe(protocol, [
      frame(protocol, "text", false, 1), frame(protocol, part, false), frame(protocol, "empty", true),
    ]);
    expect(result.finish).toHaveBeenCalledOnce();
    expect(result.finish.mock.calls[0][0]).toMatchObject({ inputTokens: 1000 });
    expect(result.finish.mock.calls[0][0]?.outputTokens).toBeUndefined();
    expect(result.final).toEqual(result.finish.mock.calls[0][0]);
    expect(result.usage).toEqual(result.final);
    await result.run();
    expect(result.fetchImpl).toHaveBeenCalledOnce();
  });

  it.each(["same", "stop", "after", "empty"] as const)("完整回执 %s 用最后一次用量结清", async (mode) => {
    const chunks = [frame(protocol, "text", false, 1)];
    if (mode === "same") chunks.push(frame(protocol, "text", true, 9));
    if (mode === "stop") chunks.push(frame(protocol, "text", false), frame(protocol, "empty", true, 9));
    if (mode === "after") chunks.push(frame(protocol, "text", true), frame(protocol, "none", false, 9));
    if (mode === "empty") chunks.push(frame(protocol, "empty", true));
    const result = await observe(protocol, chunks);
    expect(result.finish).toHaveBeenCalledOnce();
    expect(result.final).toMatchObject({ inputTokens: 1000, outputTokens: mode === "empty" ? 1 : 9 });
    expect(result.finish.mock.calls[0][0]).toEqual(result.final);
    expect(result.usage).toEqual(result.final);
  });

  it("受控流的终止帧新增输出仍需更新用量，未注入端口沿用原始计数", async () => {
    const chunks = [frame(protocol, "text", false, 1), frame(protocol, "text", true)];
    const controlled = await observe(protocol, chunks);
    expect(controlled.finish.mock.calls[0][0]?.outputTokens).toBeUndefined();
    expect(controlled.final).toEqual(controlled.finish.mock.calls[0][0]);
    const inactive = await observe(protocol, chunks, "disabled");
    expect(inactive.final?.outputTokens).toBeUndefined();
    expect(inactive.finish).not.toHaveBeenCalled();
    const legacy = await observe(protocol, chunks, "absent");
    expect(legacy.final?.outputTokens).toBe(1);
  });

  it("带计数但解析失败的中间帧不能重新授权使用此前的旧计数", async () => {
    const malformed = { ...frame(protocol, "none", false, 9), choices: "bad", candidates: "bad" };
    const bad = await observe(protocol, [
      frame(protocol, "text", false, 1), frame(protocol, "text", false), malformed, frame(protocol, "empty", true),
    ]);
    expect(bad.events.some((event) => event.type === "error")).toBe(true);
    expect(bad.finish.mock.calls[0][0]?.outputTokens).toBeUndefined();
    expect(bad.final?.outputTokens).toBeUndefined();
  });
});

it.each(["openai", "openai-compatible"] as const)(
  "%s 先有累计计数后报服务错误，无真实终止原因时不能用旧值", async (protocol) => {
    const result = await observe(protocol, [
      frame(protocol, "text", false, 1),
      { error: { message: "Interrupted", type: "error", code: "busy", param: null } },
    ]);
    expect(result.events.some((e) => e.type === "error")).toBe(true);
    expect(result.finish).toHaveBeenCalledOnce();
    expect(result.finish.mock.calls[0][0]?.outputTokens).toBeUndefined();
    expect(result.final?.outputTokens).toBeUndefined();
    await result.run();
    expect(result.fetchImpl).toHaveBeenCalledOnce();
  },
);

import { APICallError, JSONParseError, LoadAPIKeyError, NoSuchModelError, TypeValidationError, UnsupportedFunctionalityError } from "@ai-sdk/provider";
import { NoOutputGeneratedError } from "ai";
import type { LanguageModelV3CallOptions, LanguageModelV3StreamPart } from "@ai-sdk/provider";
import { convertArrayToReadableStream, MockLanguageModelV3 } from "ai/test";
import type { ProviderModel } from "@innocenceharness/harness-providers";
import { streamOneHarnessStep, type HarnessStepEvent, type StreamOneHarnessStepRequest } from "@innocenceharness/harness-ai-runtime";
import { afterEach, describe, expect, it, vi } from "vitest";
import { classifyModelConnectionError, createModelConnectionProbe, probeModelConnection } from "./modelConnection";

const errorModels = [
  { error: new LoadAPIKeyError({ message: "private credential detail" }), code: "auth" },
  { error: new APICallError({ message: "private authorization detail", url: "https://example.invalid/v1/chat", requestBodyValues: {}, statusCode: 401 }), code: "auth" },
  { error: new APICallError({ message: "private permission detail", url: "https://example.invalid/v1/chat", requestBodyValues: {}, statusCode: 403 }), code: "auth" },
  { error: Object.assign(new Error("fetch failed"), { cause: Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" }) }), code: "unreachable" },
  { error: Object.assign(new Error("connect ETIMEDOUT"), { code: "ETIMEDOUT" }), code: "unreachable" },
  { error: Object.assign(new Error("private endpoint detail"), { statusCode: 502 }), code: "unreachable" },
  { error: new APICallError({ message: "private missing model detail", url: "https://example.invalid/v1/chat", requestBodyValues: {}, statusCode: 404 }), code: "modelNotFound" },
  { error: new NoSuchModelError({ modelId: "selected-model", modelType: "languageModel", message: "private model detail" }), code: "modelNotFound" },
  { error: new JSONParseError({ text: "private malformed response", cause: new Error("private parse detail") }), code: "format" },
  { error: new TypeValidationError({ value: "private invalid response", cause: new Error("private validation detail") }), code: "format" },
  { error: new UnsupportedFunctionalityError({ functionality: "streaming", message: "private capability detail" }), code: "unsupported" },
  { error: new NoOutputGeneratedError({ message: "private missing output detail" }), code: "format" },
  { error: new Error("private unknown detail"), code: "unknown" },
  { error: { message: "Unauthorized" }, code: "auth" },
  { error: { message: "HTTP 401" }, code: "auth" },
  { error: { message: "HTTP 404" }, code: "modelNotFound" },
  { error: { message: "No output generated. Check the stream for errors." }, code: "format" },
] as const;

function modelWithStream(
  events: readonly LanguageModelV3StreamPart[],
  providerId = "configured-profile",
  modelId = "selected-model",
): ProviderModel {
  return {
    providerId,
    modelId,
    value: new MockLanguageModelV3({
      provider: providerId,
      modelId,
      doStream: { stream: convertArrayToReadableStream([...events]) },
    }),
  };
}

function finishEvents(
  finishReason: "stop" | "length" | "error" | "other" = "stop",
): LanguageModelV3StreamPart[] {
  return [
    { type: "stream-start", warnings: [] },
    { type: "text-start", id: "text-1" },
    { type: "text-delta", id: "text-1", delta: "OK" },
    { type: "text-end", id: "text-1" },
    {
      type: "finish",
      usage: {
        inputTokens: { total: 2, noCache: 2, cacheRead: 0, cacheWrite: 0 },
        outputTokens: { total: 1, text: 1, reasoning: 0 },
      },
      finishReason: { unified: finishReason, raw: finishReason },
    },
  ];
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("classifyModelConnectionError", () => {
  it.each(errorModels)("classifies $code without exposing the underlying failure", ({ error, code }) => {
    expect(classifyModelConnectionError(error)).toBe(code);
    expect(JSON.stringify(classifyModelConnectionError(error))).not.toMatch(/private|credential|authorization|endpoint|malformed|connect|validation/);
  });

  it("classifies an authentication error wrapped in a retry error", () => {
    const nested = new Error("retry wrapper");
    Object.assign(nested, { errors: [new LoadAPIKeyError({ message: "private key detail" })] });
    expect(classifyModelConnectionError(nested)).toBe("auth");
  });

  it("classifies an abort caused by the probe deadline as timeout", () => {
    const controller = new AbortController();
    controller.abort();
    expect(classifyModelConnectionError(new DOMException("The operation was aborted", "AbortError"), controller.signal)).toBe("timeout");
  });

  it("treats unrelated abort causes and cycles as unknown without leaking or recursing forever", () => {
    const cyclic = new Error("private cycle");
    cyclic.cause = cyclic;
    expect(classifyModelConnectionError(cyclic)).toBe("unknown");
    expect(classifyModelConnectionError(new DOMException("Cancelled by the caller", "AbortError"))).toBe("unknown");
  });
});

describe("probeModelConnection", () => {
  it("runs one short English request without tools or session history and returns only the selected model and latency", async () => {
    const stream = vi.fn((request: StreamOneHarnessStepRequest) => streamOneHarnessStep(request));
    const model = modelWithStream(finishEvents());
    const probe = createModelConnectionProbe(stream);

    const result = await probe(model);

    expect(result).toEqual({ ok: true, modelId: "selected-model", latencyMs: expect.any(Number) });
    expect(Number.isFinite(result.ok ? result.latencyMs : NaN)).toBe(true);
    expect(stream).toHaveBeenCalledOnce();
    const request = stream.mock.calls[0]?.[0];
    expect(request?.model).toMatchObject({ providerId: model.providerId, modelId: model.modelId, value: model.value });
    expect(request?.system).toMatch(/^[\x20-\x7e]+$/);
    expect(request?.system.length).toBeLessThanOrEqual(160);
    expect(request?.messages).toEqual([{ role: "user", parts: [{ type: "text", text: "Reply with OK." }] }]);
    expect(request?.tools).toEqual([]);
    expect(request?.signal).toBeInstanceOf(AbortSignal);
    expect(request?.maxRetries).toBe(0);
    expect(request?.onError).toBeTypeOf("function");
    expect(JSON.stringify(result)).not.toMatch(/credential|apiKey|baseURL|responseId|finishReason|usage/);
  });

  it("rejects a non-network mock before it can report success", async () => {
    const model = modelWithStream(finishEvents(), "mock", "mock");
    const stream = vi.fn((request: StreamOneHarnessStepRequest) => streamOneHarnessStep(request));
    const probe = createModelConnectionProbe(stream);
    await expect(probe(model)).resolves.toEqual({ ok: false, code: "unsupported" });
    expect(stream).not.toHaveBeenCalled();
  });

  it("rejects a provider with no executable model", async () => {
    await expect(probeModelConnection({ providerId: "configured-profile", modelId: "selected-model", value: {} } as unknown as ProviderModel))
      .resolves.toEqual({ ok: false, code: "unsupported" });
  });

  it("turns an emitted provider failure into a safe code and makes one attempt", async () => {
    const model = modelWithStream([]);
    const value = model.value as MockLanguageModelV3;
    const doStream = vi.fn(async (_options: LanguageModelV3CallOptions) => ({
      stream: convertArrayToReadableStream<LanguageModelV3StreamPart>([
        { type: "stream-start", warnings: [] },
        { type: "error", error: new APICallError({ message: "Unauthorized", url: "https://example.invalid/v1/chat", requestBodyValues: {}, statusCode: 401 }) },
      ]),
    }));
    value.doStream = doStream;
    Object.assign(value, { provider: "configured-profile.chat", modelId: "selected-model" });

    await expect(probeModelConnection(model)).resolves.toEqual({ ok: false, code: "auth" });
    expect(doStream).toHaveBeenCalledOnce();
    expect(doStream.mock.calls[0]?.[0]?.abortSignal?.aborted).toBe(false);
  });

  it("aborts a stalled request at the bounded deadline and closes its stream", async () => {
    vi.useFakeTimers();
    let signal: AbortSignal | undefined;
    const cancelled = vi.fn();
    const model = modelWithStream(finishEvents());
    const value = model.value as MockLanguageModelV3;
    value.doStream = (options) => {
      signal = options.abortSignal;
      return new Promise<never>((_resolve, reject) => {
        options.abortSignal?.addEventListener("abort", () => reject(options.abortSignal?.reason), { once: true });
      }).finally(cancelled);
    };

    const pending = probeModelConnection(model);
    await vi.advanceTimersByTimeAsync(9_000);
    expect(signal?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1_000);
    await expect(pending).resolves.toEqual({ ok: false, code: "timeout" });
    expect(signal?.aborted).toBe(true);
    expect(cancelled).toHaveBeenCalledOnce();
  });

  it("accepts a matching text completion from the selected model", async () => {
    await expect(probeModelConnection(modelWithStream(finishEvents()))).resolves.toEqual({
      ok: true,
      modelId: "selected-model",
      latencyMs: expect.any(Number),
    });
  });

  it("rejects text-only output without a finish event", async () => {
    const textOnly = modelWithStream(finishEvents().slice(0, 4));
    await expect(probeModelConnection(textOnly)).resolves.toEqual({ ok: false, code: "format" });
  });

  it("rejects a finish event for a different model", async () => {
    const model = modelWithStream(finishEvents());
    const probe = createModelConnectionProbe(async function* () {
      yield { type: "text", text: "OK" };
      yield {
        type: "finish",
        metadata: { providerId: "configured-profile", modelId: "different-model", finishReason: "stop" },
      } satisfies HarnessStepEvent;
    });
    await expect(probe(model)).resolves.toEqual({ ok: false, code: "format" });
  });

  it("rejects a finish event without text", async () => {
    const model = modelWithStream(finishEvents());
    const probe = createModelConnectionProbe(async function* () {
      yield {
        type: "finish",
        metadata: { providerId: "configured-profile", modelId: "selected-model", finishReason: "stop" },
      } satisfies HarnessStepEvent;
    });
    await expect(probe(model)).resolves.toEqual({ ok: false, code: "format" });
  });

  it("normalizes a non-stop finish reason to format", async () => {
    await expect(probeModelConnection(modelWithStream(finishEvents("other")))).resolves.toEqual({ ok: false, code: "format" });
  });
});

describe("connection probe runtime seam", () => {
  it("keeps the injected one-step runtime contract usable by the probe", async () => {
    const model: ProviderModel = {
      providerId: "configured-profile",
      modelId: "selected-model",
      value: new MockLanguageModelV3({
        provider: "configured-profile",
        modelId: "selected-model",
        doStream: {
          stream: convertArrayToReadableStream([
            { type: "stream-start", warnings: [] },
            { type: "text-start", id: "text-1" },
            { type: "text-delta", id: "text-1", delta: "OK" },
            {
              type: "finish",
              usage: {
                inputTokens: { total: 2, noCache: 2, cacheRead: 0, cacheWrite: 0 },
                outputTokens: { total: 1, text: 1, reasoning: 0 },
              },
              finishReason: { unified: "stop", raw: "stop" },
            },
          ]),
        },
      }),
    };
    const probe = createModelConnectionProbe();
    await expect(probe(model)).resolves.toEqual({ ok: true, modelId: "selected-model", latencyMs: expect.any(Number) });
  });
});

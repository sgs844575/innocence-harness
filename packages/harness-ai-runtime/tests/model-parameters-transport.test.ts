import type { LanguageModelV3 } from "@ai-sdk/provider";
import type { ApiFormat, ModelParameters, ModelRequestOptions, ProviderModel } from "@innocenceharness/harness-providers";
import messages from "@innocenceharness/provider-anthropic";
import native from "@innocenceharness/provider-google";
import compatible from "@innocenceharness/provider-openai";
import { describe, expect, it } from "vitest";
import { toSdkRequestOptions } from "../src/request-options";

const formats: ApiFormat[] = ["chat-completions", "responses", "messages", "native-generative"];
const endpoint = "https://fixture.invalid/v1";

function fixture(apiFormat: ApiFormat, options: ModelRequestOptions, capabilities?: ProviderModel["capabilities"]) {
  const calls: { url: string; init: RequestInit }[] = [];
  const create = apiFormat === "native-generative" ? native : apiFormat === "messages" ? messages : compatible;
  const model = create({
    ...options, apiFormat, capabilities, id: "custom-profile", apiKey: "test-key", model: "fixture", baseURL: endpoint,
    fetchImpl: (async (url, init) => {
      calls.push({ url: String(url), init: init! });
      return new Response("rejected", { status: 400 });
    }) as typeof fetch,
  });
  const signal = new AbortController().signal;
  async function invoke({ stream = false, cap = options.maxTokens, tools = false, structured = false } = {}) {
    const sdk = model.value as LanguageModelV3;
    const request = toSdkRequestOptions({
      ...model, requestOptions: { ...model.requestOptions, ...(cap !== undefined ? { maxTokens: cap } : {}) },
    });
    const args: Parameters<LanguageModelV3["doGenerate"]>[0] = {
      ...request, abortSignal: signal,
      prompt: [{ role: "user", content: [{ type: "text", text: "Hello" }] }],
      ...(tools ? { tools: [{ type: "function", name: "read", inputSchema: { type: "object" } }] } : {}),
      ...(structured ? { responseFormat: {
        type: "json", schema: { type: "object", properties: { answer: { type: "string" } }, required: ["answer"] },
      } as const } : {}),
    };
    return stream ? sdk.doStream(args) : sdk.doGenerate(args);
  }
  async function send(settings?: Parameters<typeof invoke>[0]) {
    await expect(invoke(settings)).rejects.toThrow();
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url.startsWith(endpoint + "/")).toBe(true);
    expect(calls[0]!.init.signal).toBe(signal);
    return JSON.parse(String(calls[0]!.init.body));
  }
  return { model, send, calls, invoke };
}

describe("实际模型请求体", () => {
  it("消息接口关闭工具时仍直接按结构化输出请求，不能生成替代工具", async () => {
    const check = fixture("messages", {}, { tools: false, structuredOutput: true });
    const body = await check.send({ structured: true });
    expect(body.tools).toBeUndefined();
    expect(body.tool_choice).toBeUndefined();
    expect(body.output_config.format).toMatchObject({ type: "json_schema", schema: { type: "object" } });
  });

  it.each(formats)("%s 请求端不能抬高模型配置的输出上限", async (format) => {
    const body = await fixture(format, { maxTokens: 1024 }).send({ cap: 8192 });
    expect(body.generationConfig?.maxOutputTokens ?? body.max_tokens ?? body.max_output_tokens).toBe(1024);
  });

  it.each(formats)("%s 关闭思考时不能由旧档位、预算或传输补全逻辑再次启用", async (format) => {
    const body = await fixture(format, {
      reasoningEffort: "high", reasoningTokenBudget: 2048, maxTokens: 1024,
    }, { reasoning: false }).send();
    expect(body.reasoning).toBeUndefined();
    expect(body.reasoning_effort).toBeUndefined();
    expect(body.thinking).toBeUndefined();
    expect(body.generationConfig?.thinkingConfig).toBeUndefined();
  });

  it.each(formats)("%s 仅向当前模型附加 JSON，保留身份、消息、流式选择和更小的本轮输出限制", async (format) => {
    const custom = { extra: { values: [null, true, 0, "sentinel"] }, sample: 0 };
    const test = fixture(format, { maxInput: 4096, maxTokens: 2048, contextWindow: 8192, customParameters: custom },
      { tools: true, parallelTools: false });
    expect(test.model.requestOptions).toMatchObject({ maxInput: 4096, maxTokens: 2048, contextWindow: 8192 });
    expect(test.model.capabilities).toMatchObject({ parallelTools: false });
    custom.extra.values.pop();
    const [body, other] = await Promise.all([test.send({ stream: true, cap: 1536, tools: true }), fixture(format, {}).send()]);
    expect(body).toMatchObject({ extra: { values: [null, true, 0, "sentinel"] }, sample: 0 });
    expect(other).not.toHaveProperty("extra");
    expect(body).not.toHaveProperty("customParameters");
    expect(JSON.stringify(body)).toContain("Hello");
    expect(body.tools).toHaveLength(1);
    expect(JSON.stringify(body)).not.toContain("test-key");
    const headers = new Headers(test.calls[0]!.init.headers);
    if (format === "messages") expect(headers.get("x-api-key")).toBe("test-key");
    else if (format === "native-generative") expect(headers.get("x-goog-api-key")).toBe("test-key");
    else expect(headers.get("authorization")).toBe("Bearer test-key");
    if (format === "native-generative") {
      expect(body.generationConfig.maxOutputTokens).toBe(1536);
      expect(test.calls[0]!.url).toContain("streamGenerateContent");
    } else {
      expect(body.stream).toBe(true);
      expect(body.model).toBe("fixture");
      expect(format === "responses" ? body.max_output_tokens : body.max_tokens).toBe(1536);
      if (format === "messages") expect(body.tool_choice.disable_parallel_tool_use).toBe(true);
      else expect(body.parallel_tool_calls).toBe(false);
    }
  });

  it.each(["chat-completions", "responses"] as const)("%s 能区分标准最高级别、显式映射、关闭和自定义级别", async (format) => {
    for (const [level, mapped, expected] of [
      ["max", false, "xhigh"], ["max", true, "max"], ["deep", true, "deep"], ["off", false, undefined], ["none", false, "none"],
    ] as const) {
      const body = await fixture(format, { reasoningEffort: level, reasoningEffortMapped: mapped }).send();
      expect(format === "responses" ? body.reasoning?.effort : body.reasoning_effort).toBe(expected);
    }
    expect(() => fixture(format, { reasoningTokenBudget: 4096 })).toThrow(/budget/i);
  });

  it("思考和答案共享总输出上限，显式预算不会被档位覆盖或叠加两次", async () => {
    const test = fixture("messages", { maxTokens: 6144, reasoningTokenBudget: 1536, reasoningEffort: "high" });
    expect(toSdkRequestOptions(test.model).maxOutputTokens).toBe(4608);
    expect(await test.send({ cap: 2048 })).toMatchObject({
      max_tokens: 2048, thinking: { type: "enabled", budget_tokens: 1536 },
    });
    const legacy = await fixture("messages", { maxTokens: 4096, reasoningEffort: "high" }).send();
    expect(legacy.max_tokens).toBe(4096);
    expect(legacy.thinking.budget_tokens).toBeGreaterThanOrEqual(1024);
    expect(legacy.thinking.budget_tokens).toBeLessThan(4096);
    const mapped = await fixture("messages", { maxTokens: 4096, reasoningEffort: "max", reasoningEffortMapped: true }).send();
    expect(mapped.output_config.effort).toBe("max");
  });

  it("本轮窗口缩小时只收紧自动换算预算，显式预算相同也必须保持不变", async () => {
    const options = { maxTokens: 8192, contextWindow: 16000, reasoningEffort: "high" };
    const automatic = fixture("messages", options);
    expect(automatic.model.requestOptions).toMatchObject({ minimumReasoningTokens: 1024, reasoningTokenBudget: 7168 });
    expect(await automatic.send({ cap: 3072 })).toMatchObject({
      max_tokens: 3072, thinking: { type: "enabled", budget_tokens: 2048 },
    });
    expect(automatic.model.requestOptions?.reasoningTokenBudget).toBe(7168);
    const exact = fixture("messages", { ...options, reasoningTokenBudget: 7168 });
    expect(exact.model.requestOptions?.minimumReasoningTokens).toBeUndefined();
    await expect(exact.invoke({ cap: 3072 })).rejects.toThrow(/budget/i);
    expect(exact.calls).toHaveLength(0);
    const exhausted = fixture("messages", options);
    await expect(exhausted.invoke({ cap: 1024 })).rejects.toThrow(/budget/i);
    expect(exhausted.calls).toHaveLength(0);
  });

  it.each(["off", "none"])("选择 %s 时预算不重新开启思考", async (level) => {
    const options = { reasoningEffort: level, reasoningTokenBudget: 2000, maxTokens: 3000 };
    expect(await fixture("messages", options).send()).not.toHaveProperty("thinking");
    expect((await fixture("native-generative", options).send()).generationConfig).not.toHaveProperty("thinkingConfig");
  });

  it("原生请求合并嵌套生成设置、常见采样别名和思考预算，不同时发送预算与级别", async () => {
    const body = await fixture("native-generative", {
      maxTokens: 4096, reasoningEffort: "medium", reasoningTokenBudget: 128,
      customParameters: { temperature: 0, top_k: 7, top_p: 0.8, generationConfig: { seed: 42, stopSequences: ["end"] } },
    }).send();
    expect(body.generationConfig).toEqual({
      temperature: 0, topK: 7, topP: 0.8, maxOutputTokens: 4096, seed: 42,
      stopSequences: ["end"], thinkingConfig: { thinkingBudget: 128 },
    });
    expect(body).not.toHaveProperty("top_p");
    const other = await fixture("native-generative", { reasoningEffort: "minimal", customParameters: { topK: 4, topP: 0 } }).send();
    expect(other.generationConfig).toMatchObject({ topK: 4, topP: 0, thinkingConfig: { thinkingLevel: "minimal" } });
  });

  it("原生协议有预算时无需解析其他接口的映射级别", async () => {
    const body = await fixture("native-generative", {
      reasoningEffort: "deep", reasoningEffortMapped: true, reasoningTokenBudget: 384, maxTokens: 1024,
    }).send();
    expect(body.generationConfig.thinkingConfig).toEqual({ thinkingBudget: 384 });
  });

  it("无效档位、冲突的预算和危险嵌套参数均在发送前拒绝，不回显原值", async () => {
    for (const [format, options] of [
      ["native-generative", { reasoningEffort: "sentinel", reasoningEffortMapped: true }],
      ["native-generative", { maxTokens: 128, reasoningTokenBudget: 128 }],
      ["messages", { maxTokens: 1024, reasoningTokenBudget: 1536 }],
      ["messages", { maxTokens: 4096, reasoningTokenBudget: 512 }],
      ["messages", { reasoningEffort: "sentinel" }],
    ] as const) {
      const check = fixture(format, options);
      expect(() => toSdkRequestOptions(check.model)).toThrow(/^(?!.*sentinel)/);
      expect(check.calls).toHaveLength(0);
    }
    for (const format of formats) {
      expect(() => fixture(format, { customParameters: { extras: { max_output_tokens: "sentinel" } } }))
        .toThrow(/^(?!.*sentinel)/);
    }
  });

  it("不允许自定义字段覆盖运行时参数或使用别名重复设置", async () => {
    const invalid: ModelParameters[] = [
      { generationConfig: { temperature: 0 } },
      { top_p: 1, generationConfig: { topP: 0.8 } },
      { generationConfig: "sentinel" },
    ];
    for (const customParameters of invalid) {
      const check = fixture("native-generative", { temperature: 0.3, customParameters });
      await expect(check.invoke()).rejects.toThrow(/^(?!.*sentinel).*conflicting model request parameters/);
      expect(check.calls).toHaveLength(0);
    }
  });
});

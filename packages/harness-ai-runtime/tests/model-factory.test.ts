import { afterEach, describe, expect, it, vi } from "vitest";
import { createModelFactory } from "../src/index";
import { clearProxyEnv } from "./proxy-env";

describe("createModelFactory", () => {
  afterEach(() => { vi.unstubAllEnvs(); });

  it("rejects an unsupported provider protocol", () => {
    expect(() =>
      createModelFactory().create({
        providerId: "x",
        protocol: "unknown",
        modelId: "m",
        credential: "secret",
      }),
    ).toThrow("Unsupported provider protocol");
  });

  it("rejects a missing credential without exposing its value", () => {
    expect(() =>
      createModelFactory().create({
        providerId: "x",
        protocol: "openai",
        modelId: "m",
        credential: "",
      }),
    ).toThrow("Provider credential is required");
  });

  it("preserves the neutral metadata and custom base URL for compatible models", () => {
    clearProxyEnv();
    const model = { opaque: true };
    const createOpenAI = vi.fn(() => ({ chat: vi.fn(() => model) }));
    const createOpenAICompatible = vi.fn(() => ({ chatModel: vi.fn(() => model) }));
    const factory = createModelFactory({ createOpenAI, createOpenAICompatible });

    const result = factory.create({
      providerId: "gateway",
      protocol: "openai-compatible",
      modelId: "custom-model",
      credential: "secret",
      baseURL: "https://example.invalid/v1",
      capabilities: { tools: true },
    });

    // 兼容协议走 openai-compatible 通道（reasoning_content → 思考流事件）。
    expect(createOpenAI).not.toHaveBeenCalled();
    expect(createOpenAICompatible).toHaveBeenCalledWith({
      apiKey: "secret",
      baseURL: "https://example.invalid/v1",
      name: "gateway",
    });
    expect(result).toEqual({
      value: model,
      providerId: "gateway",
      apiFormat: "chat-completions",
      modelId: "custom-model",
      capabilities: { tools: true },
    });
  });

  it("preserves neutral model request defaults without exposing SDK types", () => {
    const model = { opaque: true };
    const createGoogleGenerativeAI = vi.fn(() => ({ chat: vi.fn(() => model) }));
    const factory = createModelFactory({ createGoogleGenerativeAI });

    const result = factory.create({
      providerId: "native",
      protocol: "google",
      modelId: "model",
      credential: "secret",
      requestOptions: {
        temperature: 0.2,
        maxTokens: 4096,
        reasoningEffort: "high",
        reasoningTokenBudget: 32768,
      },
    });

    expect(result).toMatchObject({
      value: model,
      providerId: "native",
      modelId: "model",
      requestOptions: {
        temperature: 0.2,
        maxTokens: 4096,
        reasoningEffort: "high",
        reasoningTokenBudget: 32768,
      },
    });
  });
});

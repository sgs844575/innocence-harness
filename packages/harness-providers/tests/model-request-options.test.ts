import { describe, expect, it } from "vitest";
import { pickModelRequestOptions, reasoningOptionIssue } from "../src/index";

describe("模型调用快照", () => {
  it("排除身份与传输信息，逐层隔离自定义参数", () => {
    const input = {
      id: "fixture", apiKey: "fixture-only", baseURL: "https://example.invalid", fetchImpl: async () => {},
      customParameters: { extra: { values: [null, 2] } }, reasoningEffort: "custom", reasoningEffortMapped: true,
      reasoningTokenBudget: 2000, temperature: 0, contextWindow: 8192, maxInput: 8192, maxTokens: 4096,
    };
    const options = pickModelRequestOptions(input);
    input.customParameters.extra.values[0] = 1;
    expect(options).toEqual({
      customParameters: { extra: { values: [null, 2] } }, reasoningEffort: "custom", reasoningEffortMapped: true,
      reasoningTokenBudget: 2000, temperature: 0, contextWindow: 8192, maxInput: 8192, maxTokens: 4096,
    });
    expect(pickModelRequestOptions({ reasoningEffort: "", reasoningEffortMapped: true })).toBeUndefined();
  });

  it("不把非法设置交给传输，也不在错误中包含内容", () => {
    expect(() => pickModelRequestOptions({ customParameters: { apiKey: "fixture" } })).toThrow(/^Invalid custom model parameters$/);
    expect(() => pickModelRequestOptions({ maxTokens: 0 })).toThrow(/^Invalid token limit$/);
  });

  it("按接口、总输出和剩余窗口限制思考预算，显式关闭不触发预算", () => {
    const config = { maxTokens: 1300, reasoningTokenBudget: 1024, reasoningEffort: "custom" };
    expect(reasoningOptionIssue("chat-completions", config)).toBe("budgetUnsupported");
    expect(reasoningOptionIssue("responses", config)).toBe("budgetUnsupported");
    for (const format of ["messages", "native-generative"] as const) {
      expect(reasoningOptionIssue(format, config)).toBeUndefined();
      expect(reasoningOptionIssue(format, { ...config, maxTokens: 1024 })).toBe("budgetRange");
      expect(reasoningOptionIssue(format, { ...config, contextWindow: 1024 })).toBe("budgetRange");
      expect(reasoningOptionIssue(format, { ...config, maxTokens: 1024, reasoningEffort: "off" })).toBeUndefined();
      expect(reasoningOptionIssue(format, { reasoningEffort: "custom" })).toBe("effortUnsupported");
    }
    expect(reasoningOptionIssue("messages", { reasoningTokenBudget: 1023 })).toBe("budgetRange");
    expect(reasoningOptionIssue("native-generative", { reasoningTokenBudget: 1 })).toBeUndefined();
  });

  it("区分旧档位推算和直接指定的接口值", () => {
    const config = { maxTokens: 1024, reasoningEffort: "high" };
    expect(reasoningOptionIssue("messages", config)).toBe("budgetRange");
    expect(reasoningOptionIssue("messages", { ...config, reasoningEffortMapped: true })).toBeUndefined();
    expect(reasoningOptionIssue("messages", { reasoningEffort: "minimal" })).toBeUndefined();
    expect(reasoningOptionIssue("messages", { reasoningEffort: "minimal", reasoningEffortMapped: true })).toBe("effortUnsupported");
    expect(reasoningOptionIssue("native-generative", { reasoningEffort: "max" })).toBeUndefined();
    expect(reasoningOptionIssue("native-generative", { reasoningEffort: "max", reasoningEffortMapped: true })).toBe("effortUnsupported");
  });
});

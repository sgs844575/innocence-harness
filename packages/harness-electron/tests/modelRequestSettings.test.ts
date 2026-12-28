import { describe, expect, it } from "vitest";
import { mergeSettings, type ModelInfo } from "../src/index";
import { modelRequestSettings } from "../src/modelRequestSettings";

const config = (model: Partial<ModelInfo>) => mergeSettings({
  activeProfileId: "p", activeModel: "same", reasoningEffort: "max",
  profiles: ["p", "q"].map((id) => ({
    id, name: id, kind: "google", apiFormat: "native-generative", enabled: true, apiKey: "test",
    models: [{ id: "same", source: "manual", ...model }],
  })),
});

describe("模型调用配置", () => {
  it("优先本模型的选择和默认档位，映射后保留自定义值", () => {
    const settings = config({
      reasoningEfforts: ["off", "low", "deep"], defaultReasoningEffort: "low",
      selectedReasoningEffort: "deep", reasoningParamMap: { deep: "max" }, reasoningTokenBudget: 2048,
    });
    const [one, two] = settings.profiles;
    two!.models[0]!.selectedReasoningEffort = "";
    expect(modelRequestSettings(one!, "same", "max")).toMatchObject({
      reasoningEffort: "max", reasoningEffortMapped: true, reasoningTokenBudget: 2048,
    });
    expect(modelRequestSettings(two!, "same", "max").reasoningEffort).toBe("low");
    const saved = mergeSettings(JSON.parse(JSON.stringify(settings)));
    expect(saved.profiles.map((p) => p.models[0]!.selectedReasoningEffort)).toEqual(["deep", ""]);
  });

  it("禁用思考或选择关闭时不发送预算，不继承其他模型档位", () => {
    for (const overrides of [{ reasoning: false }, { selectedReasoningEffort: "off" }]) {
      const profile = config({ reasoningTokenBudget: 2048, ...overrides }).profiles[0]!;
      const actual = modelRequestSettings(profile, "same", "high");
      expect(actual.reasoningTokenBudget).toBeUndefined();
      expect(actual.reasoningEffort).not.toBe("high");
    }
    const profile = config({ reasoningEfforts: ["low", "high"] }).profiles[0]!;
    expect(modelRequestSettings(profile, "same", "max").reasoningEffort).toBeUndefined();
    expect(modelRequestSettings(profile, "same").capabilities?.inputImage).toBe(false);
    const disabled = config({ selectedReasoningEffort: "off", reasoningParamMap: { off: "high" } }).profiles[0]!;
    expect(modelRequestSettings(disabled, "same", "high").reasoningEffort).toBe("off");
  });

  it("单独投影输入、输出、原生和执行能力，明确的关闭不被默认值覆盖", () => {
    const profile = config({
      inputModalities: ["text", "audio", "document"], outputModalities: ["text", "image"],
      nativeCapabilities: ["webSearch", "document"], capabilities: ["tools", "structuredOutput"],
      maxOutput: 1200, maxInput: 4800, contextWindow: 5000,
      customParameters: { temperature: 0, flags: { ready: true } },
    }).profiles[0]!;
    expect(modelRequestSettings(profile, "same")).toMatchObject({
      maxTokens: 1200, maxInput: 4800, contextWindow: 5000, customParameters: { temperature: 0 },
      capabilities: {
        inputText: true, inputImage: false, inputAudio: true, inputDocument: true,
        outputText: true, outputImage: true, outputAudio: false,
        nativeWebSearch: true, nativeDocument: true, nativeTools: false,
        tools: true, parallelTools: false, structuredOutput: true, systemMessage: false, streaming: false,
      },
    });
  });
});

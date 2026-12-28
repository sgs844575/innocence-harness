import { describe, expect, expectTypeOf, it } from "vitest";
import { mergeSettings, validateModelConfiguration, type ModelInfo } from "../src/index";
import type { ModelInfo as IpcModel } from "../../../src/shared/ipc";
import { PRESET_MODELS, modelFromPreset } from "../src/modelPresets";

function restore(model: unknown) {
  return mergeSettings({
    activeProfileId: "local", activeModel: "custom",
    profiles: [{ id: "local", kind: "openai", name: "local", baseURL: "", enabled: true, apiKey: "", models: [model] }],
  }).profiles[0]!.models[0]!;
}

const custom = {
  id: "custom", source: "manual", dirty: true, name: "日常", group: "general",
  inputModalities: ["text", "image", "audio", "document"], outputModalities: ["text", "audio"],
  capabilities: ["tools", "reasoning", "systemMessage"], nativeCapabilities: ["document", "reasoning", "webSearch"],
  reasoningEfforts: ["off", "high", "deep"], defaultReasoningEffort: "deep",
  reasoningTokenBudget: 8192, reasoningParamMap: { deep: "extra" },
  contextWindow: 100000, maxInput: 96000, maxOutput: 16000, priceInput: 0,
  customParameters: { temperature: 0, top_p: 0.8, preferences: { enabled: false, values: ["high", 0, true, null] } },
} satisfies ModelInfo;

describe("模型配置读写", () => {
  it("所有内置服务预设经设置存储重载后保持字段与数值", () => {
    let checked = 0;
    for (const [name, entries] of Object.entries(PRESET_MODELS)) {
      const models = Object.keys(entries).map((id) => modelFromPreset(name, id));
      const saved = mergeSettings({
        profiles: [{ id: "local", name, enabled: true, kind: "openai", models }],
      });
      const disk = JSON.stringify(saved);
      const restored = mergeSettings(JSON.parse(disk));
      expect(restored.profiles[0]!.models).toMatchObject(models);
      expect(restored).toEqual(saved);
      checked += models.length;
    }
    expect(checked).toBeGreaterThan(800);
  });

  it("完整配置和零价经保存、重启后保持，镜像类型双向兼容", () => {
    expectTypeOf<ModelInfo>().toExtend<IpcModel>();
    expectTypeOf<IpcModel>().toExtend<ModelInfo>();
    expect(validateModelConfiguration(custom)).toBeUndefined();
    const model = restore(custom);
    expect(model).toMatchObject(custom);
    expect(model).toMatchObject({ vision: true, audio: true, video: false, pdf: true,
      tools: true, parallelTools: false, streaming: false, webSearch: true, structuredOutput: false });
    expect(restore(JSON.parse(JSON.stringify(model)))).toEqual(model);
    expect(model.customParameters?.preferences).not.toBe(custom.customParameters.preferences);
  });

  it("未指定、明确关闭和空集合各有独立含义，保留旧配置", () => {
    const base = { id: "example", source: "manual" };
    expect(restore(base).inputModalities).toBeUndefined();
    expect(restore({ ...base, tools: false, reasoning: false, streaming: true, vision: false }))
      .toMatchObject({ tools: false, reasoning: false, streaming: true, vision: false });
    expect(restore({ ...base, inputModalities: [], outputModalities: [], capabilities: [], nativeCapabilities: [] }))
      .toMatchObject({ inputModalities: [], outputModalities: [], capabilities: [], nativeCapabilities: [],
        tools: false, vision: false, streaming: false, webSearch: false });
    expect(restore({ ...base, outputModalities: ["vector"] }).outputModalities).toEqual(["vector"]);
    expect(restore({ ...base, reasoningEfforts: [" 高 ", "高", "off"] }).reasoningEfforts).toEqual(["高", "off"]);
  });

  it.each([
    { maxInput: 0 }, { maxOutput: -1 }, { contextWindow: 3.5 }, { maxOutput: Infinity },
    { maxInput: Number.MAX_SAFE_INTEGER + 1 }, { maxInput: 100001 }, { maxOutput: 100001 },
    { reasoningTokenBudget: 16001 }, { defaultReasoningEffort: "unavailable" },
    { inputModalities: ["invalid"] }, { outputModalities: "text" }, { audio: 0 },
    { reasoningParamMap: { high: 1 } }, { reasoningEfforts: ["high", "high"] },
    { capabilities: ["parallelTools"] }, { customParameters: [] }, { customParameters: null },
  ])("拒绝无效的手动配置 %#", (patch) => {
    expect(validateModelConfiguration({ ...custom, ...patch })).toBeDefined();
  });

  it("加载旧文件时过滤非法字段，不因单个模型阻止其他设置读取", () => {
    const restored = restore({ ...custom, maxInput: 1.2, maxOutput: 100001, customParameters: { headers: {} } });
    expect(restored.name).toBe("日常");
    expect(restored.maxInput).toBeUndefined();
    expect(restored.maxOutput).toBeUndefined();
    expect(restored.customParameters).toBeUndefined();
    expect(restore({ ...custom, maxOutput: undefined, reasoningTokenBudget: 100001 }).reasoningTokenBudget).toBeUndefined();
  });
});

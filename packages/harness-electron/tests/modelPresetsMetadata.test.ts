import { describe, expect, it } from "vitest";
import { PRESET_MODELS, modelFromPreset, resolvePresetMeta } from "../src/modelPresets";
import { validateModelConfiguration } from "../src/modelConfiguration";
import type { CatalogModel } from "../src/modelPresetMetadata";
import registry from "../src/presets/models.json";
import services from "../src/presets/provider-models.json";

const models = registry.models as (CatalogModel & { capabilities: string[] })[];
const aliases = services.overrides;

describe("模型预设完整性", () => {
  it("全部预设、规范条目及服务别名都能通过配置校验", () => {
    const failures: string[] = [];
    const check = (service: string, id: string) => {
      if (!resolvePresetMeta(service, id)) failures.push(`${service}/${id} missing`);
      const item = modelFromPreset(service, id);
      const issue = validateModelConfiguration(item);
      if (issue) failures.push(`${service}/${id} ${issue.field}`);
    };
    for (const [name, table] of Object.entries(PRESET_MODELS)) {
      for (const id of Object.keys(table)) check(name, id);
    }
    for (const item of models) check("", item.id);
    for (const item of aliases) check(item.providerId, item.apiModelId ?? item.modelId);
    expect(failures).toEqual([]);
  });

  it("人工修正上限时保留规范表的名称、模态和思考档位", () => {
    const corrected = models.find((item) => item.maxOutputTokens === 64000 && item.reasoning?.supportedEfforts?.length &&
      resolvePresetMeta(item.ownedBy!, item.id)?.maxOutput === 32000)!;
    const meta = resolvePresetMeta(corrected.ownedBy!, corrected.id)!;
    expect(meta.name).toBe(corrected.name);
    expect(meta.outputModalities).toEqual(corrected.outputModalities);
    expect(meta.reasoningEfforts).toEqual(corrected.reasoning?.supportedEfforts);
    expect(meta.tools).toBe(true);
  });

  it("所有规范模态都可回读，服务未声明可调级别时不误用基础模型档位", () => {
    for (const item of models) {
      const meta = resolvePresetMeta("", item.id)!;
      for (const input of item.inputModalities ?? []) expect(meta.inputModalities).toContain(input);
      for (const output of item.outputModalities ?? []) expect(meta.outputModalities).toContain(output);
    }
    const fixed = aliases.find((entry) => Object.values(entry.reasoningContracts ?? {}).some((contract) =>
      contract?.support?.controls?.length === 0 && !contract.wire?.disabled) &&
      models.find((model) => model.id === entry.modelId)?.reasoning?.supportedEfforts?.length)!;
    expect(resolvePresetMeta(fixed.providerId, fixed.apiModelId ?? fixed.modelId)?.reasoningEfforts).toBeUndefined();
  });

  it("规范清单中的最大输入、窗口、输入输出类型和文档能力完整保留", () => {
    const limited = models.filter((model) => model.maxInputTokens != null);
    expect(limited.length).toBeGreaterThan(0);
    for (const item of limited) {
      const meta = resolvePresetMeta("", item.id)!;
      expect(meta.maxInput).toBe(item.maxInputTokens);
      expect(meta.contextWindow).toBe(item.contextWindow);
    }
    const rich = models.find((item) => item.inputModalities?.includes("audio") &&
      item.inputModalities.includes("video") && item.capabilities.includes("file-input") &&
      item.capabilities.includes("structured-output") && item.capabilities.includes("function-call"))!;
    const meta = resolvePresetMeta("", rich.id)!;
    expect(meta.inputModalities).toEqual(expect.arrayContaining(["text", "image", "audio", "video", "document"]));
    expect(meta.outputModalities).toEqual(rich.outputModalities);
    expect(meta).toMatchObject({ vision: true, audio: true, video: true, pdf: true, tools: true, structuredOutput: true });
    expect(meta.capabilities).toEqual(expect.arrayContaining(["tools", "structuredOutput", "streaming", "systemMessage"]));
    expect(meta.nativeCapabilities).toEqual(expect.arrayContaining(["image", "audio", "video", "document", "tools", "structuredOutput"]));
    expect(meta.nativeCapabilities).not.toContain("webSearch");
  });

  it("向量、重排和纯媒体模型不补对话能力，未知能力不写成明确关闭", () => {
    const embedding = models.find((entry) => entry.capabilities.includes("embedding"))!;
    const meta = resolvePresetMeta("", embedding.id)!;
    expect(meta.outputModalities).toEqual(["vector"]);
    expect(meta.capabilities).toContain("embedding");
    expect(meta.capabilities).not.toContain("streaming");
    const rank = models.find((entry) => entry.capabilities.includes("rerank"))!;
    expect(resolvePresetMeta("", rank.id)?.capabilities).toEqual(["rerank"]);
    const media = models.find((entry) => entry.outputModalities?.length === 1 && entry.outputModalities[0] === "audio")!;
    expect(resolvePresetMeta("", media.id)?.outputModalities).toEqual(["audio"]);
    expect(resolvePresetMeta("", media.id)?.capabilities ?? []).not.toContain("systemMessage");
    const unknown = models.find((entry) => !entry.capabilities.length && !entry.inputModalities)!;
    expect(resolvePresetMeta("", unknown.id)?.capabilities).toBeUndefined();
    expect(resolvePresetMeta("", unknown.id)?.nativeCapabilities).toBeUndefined();
  });

  it("按服务的别名与规范模型相互隔离，归一化变体使用同一覆盖", () => {
    const override = aliases.find((entry) => entry.limits?.contextWindow &&
      models.some((model) => model.id === entry.modelId && model.contextWindow !== entry.limits!.contextWindow))!;
    const apiId = override.apiModelId ?? override.modelId;
    const original = models.find((model) => model.id === override.modelId)!;
    expect(resolvePresetMeta(override.providerId, apiId)?.contextWindow).toBe(override.limits!.contextWindow);
    expect(resolvePresetMeta(override.providerId, apiId.toUpperCase().replaceAll(".", "_"))?.contextWindow)
      .toBe(override.limits!.contextWindow);
    expect(resolvePresetMeta("", original.id)?.contextWindow).toBe(original.contextWindow);
    const standalone = aliases.find((entry) => entry.limits?.maxOutputTokens &&
      !models.some((model) => model.id === entry.modelId))!;
    expect(resolvePresetMeta(standalone.providerId, standalone.apiModelId ?? standalone.modelId)?.maxOutput)
      .toBe(standalone.limits!.maxOutputTokens);
  });

  it("其他服务查询独占别名只获得规范模型，不继承专属上限或能力调整", () => {
    const limited = aliases.find((entry) => entry.apiModelId && entry.limits?.contextWindow === 128000 &&
      models.some((model) => model.id === entry.modelId && model.contextWindow === 131072))!;
    expect(resolvePresetMeta(limited.providerId, limited.apiModelId!)?.contextWindow).toBe(128000);
    expect(resolvePresetMeta("unrelated", limited.apiModelId!)?.contextWindow).toBe(131072);
    const independent = aliases.find((entry) => entry.limits && entry.apiModelId &&
      !models.some((model) => model.id === entry.modelId))!;
    expect(resolvePresetMeta("unrelated", independent.apiModelId!)).toBeUndefined();
    for (const entry of aliases.filter((item) => item.apiModelId && item.capabilities?.remove)) {
      expect(resolvePresetMeta("unrelated", entry.apiModelId!)).toEqual(resolvePresetMeta("unrelated", entry.modelId));
    }
  });

  it("多协议的服务只在相应格式下读取该格式的思考档位和默认值", () => {
    const different = aliases.filter((item) => {
      const contracts = Object.values(item.reasoningContracts ?? {});
      return contracts.some((contract) => !contract?.support) && contracts.some((contract) => contract?.support);
    });
    expect(different.length).toBeGreaterThan(0);
    for (const item of different) {
      const id = item.apiModelId ?? item.modelId;
      const support = Object.values(item.reasoningContracts!).find((contract) => contract?.support)!.support!;
      const base = resolvePresetMeta("", item.modelId);
      const original = resolvePresetMeta(item.providerId, id, "chat-completions");
      expect(original?.reasoningEfforts).toEqual(base?.reasoningEfforts);
      expect(original?.defaultReasoningEffort).toBeUndefined();
      expect(resolvePresetMeta(item.providerId, id)?.defaultReasoningEffort).toBeUndefined();
      expect(resolvePresetMeta(item.providerId, id, "messages")?.defaultReasoningEffort).toBeUndefined();
      const selected = modelFromPreset(item.providerId, id, "responses");
      expect(selected.reasoningEfforts).toEqual(support.supportedEfforts);
      expect(selected.defaultReasoningEffort).toBe(support.defaultEffort);
      expect(validateModelConfiguration(selected)).toBeUndefined();
    }
  });

  it("处理服务的添加、移除和强制覆盖，不能从基础模型补回被移除的输入", () => {
    const removed = aliases.find((entry) => entry.capabilities?.remove?.includes("audio-recognition") &&
      models.some((model) => model.id === entry.modelId && model.inputModalities?.includes("audio")))!;
    const meta = resolvePresetMeta(removed.providerId, removed.apiModelId ?? removed.modelId)!;
    expect(meta.inputModalities).toContain("image");
    expect(meta.inputModalities).not.toContain("audio");
    expect(meta.nativeCapabilities).not.toContain("audio");
    expect(meta.audio).not.toBe(true);
    expect(resolvePresetMeta("", removed.modelId)?.inputModalities).toContain("audio");
    for (const op of ["force", "add"] as const) {
      const item = aliases.find((entry) => entry.capabilities?.[op]?.includes("image-generation") &&
        entry.outputModalities?.length === 1)!;
      expect(resolvePresetMeta(item.providerId, item.apiModelId ?? item.modelId)?.outputModalities).toEqual(["image"]);
    }
  });

  it("提取服务思考档位和默认值，仅复用能力声明，禁止携带原始请求配置", () => {
    const item = aliases.find((alias) => Object.keys(alias.reasoningContracts ?? {}).length === 1 &&
      Object.values(alias.reasoningContracts ?? {}).some((contract) =>
      contract?.support?.supportedEfforts?.includes("xhigh") && contract.support.defaultEffort))!;
    const support = Object.values(item.reasoningContracts!).find((contract) => contract?.support?.defaultEffort)!.support!;
    const meta = resolvePresetMeta(item.providerId, item.apiModelId ?? item.modelId)!;
    expect(meta.reasoningEfforts).toEqual(support.supportedEfforts);
    expect(meta.defaultReasoningEffort).toBe(support.defaultEffort);
    expect(meta.nativeCapabilities).toContain("reasoning");
    for (const table of Object.values(PRESET_MODELS)) {
      for (const entry of Object.values(table)) {
        expect(entry).not.toHaveProperty("customParameters");
        expect(entry).not.toHaveProperty("wire");
        expect(entry).not.toHaveProperty("pricing");
      }
    }
  });

  it("同一模型的不同配置不能通过预设共用可变数组", () => {
    const entry = models.find((model) => model.reasoning?.supportedEfforts?.length)!;
    const first = modelFromPreset("", entry.id);
    const second = modelFromPreset("", entry.id);
    first.reasoningEfforts!.length = 0;
    expect(second.reasoningEfforts!.length).toBeGreaterThan(0);
    expect(resolvePresetMeta("", entry.id)?.reasoningEfforts).toEqual(second.reasoningEfforts);
  });

  it("找不到的条目不能命中原型链", () => {
    expect(resolvePresetMeta("constructor", "constructor")).toBeUndefined();
    expect(resolvePresetMeta("__proto__", "__proto__")).toBeUndefined();
  });
});

// 模型清单宿主适配测试：净化（不可信插件输出）、boot 装载降级、cherry +
// 清单按字段合并。
import { describe, expect, expectTypeOf, it, vi } from "vitest";
import { mergeSettings, modelRequestSettings } from "@innocenceharness/harness-electron";
import { applySettingsPatch } from "./settingsPatchMutation";
import { toSettingsMirror } from "./settingsMirror";
import { matchModelCatalog, mergeModelMeta, resolveCatalogModel, sanitizeCatalogMeta } from "./modelCatalog";
import services from "../../packages/harness-electron/src/presets/provider-models.json";
import { MODEL_CATALOG, matchCatalogEntry, type CatalogModelMeta } from "@innocenceharness/plugin-model-catalog";

describe("按服务接口补齐模型元数据", () => {
  it("改价和改名不让固定思考档位的接口继承全局选择", () => {
    let checked = 0;
    for (const entry of services.overrides) {
      for (const [protocol, contract] of Object.entries(entry.reasoningContracts ?? {})) {
        if (contract?.support?.controls?.length !== 0) continue;
        const apiFormat = protocol.endsWith("-messages") ? "messages" :
          protocol.endsWith("-responses") ? "responses" : "chat-completions";
        const modelId = entry.apiModelId ?? entry.modelId;
        const model = resolveCatalogModel(entry.providerId, modelId, apiFormat);
        if (!model.reasoning) continue;
        const profileId = "configured";
        const original = mergeSettings({
          activeProfileId: profileId, activeModel: modelId, reasoningEffort: "high",
          profiles: [{ id: profileId, name: entry.providerId, apiFormat, enabled: true, models: [model] }],
        });
        const priced = applySettingsPatch(original, { modelRates: { profileId, modelId, prices: { priceInput: 1 } } });
        const renamed = applySettingsPatch(priced, { modelConfiguration: {
          op: "edit", profileId, modelId, changes: { name: "Custom" },
        } });
        const empty = { ...original, profiles: [{ ...original.profiles[0], models: [] }] };
        const matched = applySettingsPatch(empty, { modelConfiguration: {
          op: "add", profileId, models: [{ ...model, source: "manual", dirty: true }],
        } });
        const fetched = applySettingsPatch(empty, { modelConfiguration: {
          op: "add", profileId, models: [{ ...model, source: "fetch" }],
        } });
        for (const snapshot of [original, priced, renamed, mergeSettings(JSON.parse(JSON.stringify(renamed))), matched, fetched, mergeSettings(JSON.parse(JSON.stringify(matched)))]) {
          expect(modelRequestSettings(snapshot.profiles[0], modelId, snapshot.reasoningEffort).reasoningEffort).toBeUndefined();
          expect(toSettingsMirror(snapshot).profiles[0].models[0].reasoningEffortFixed).toBe(true);
          expect(toSettingsMirror({ ...snapshot, activeModel: "another" }).profiles[0].models[0].reasoningEffortFixed).toBe(true);
          expect(snapshot.profiles[0].models[0]).not.toHaveProperty("reasoningEffortFixed");
        }
        const overridden = applySettingsPatch(matched, { modelConfiguration: {
          op: "edit", profileId, modelId, changes: { reasoningEfforts: ["low"], defaultReasoningEffort: "low" },
        } });
        expect(modelRequestSettings(overridden.profiles[0], modelId, "high").reasoningEffort).toBe("low");
        expect(toSettingsMirror(overridden).profiles[0].models[0].reasoningEffortFixed).toBeUndefined();
        checked++;
      }
    }
    expect(checked).toBeGreaterThan(0);
  });

  it("服务未提供可调档位时，家族匹配不能重新放开档位", () => {
    let count = 0;
    for (const entry of services.overrides) {
      const contracts = Object.entries(entry.reasoningContracts ?? {});
      for (const [protocol, contract] of contracts) {
        if (contract?.support?.controls?.length !== 0) continue;
        const apiFormat = protocol.endsWith("-messages") ? "messages" :
          protocol.endsWith("-responses") ? "responses" : "chat-completions";
        const model = resolveCatalogModel(entry.providerId, entry.apiModelId ?? entry.modelId, apiFormat, {
          id: "family", meta: {
            reasoningEfforts: ["low", "high"], defaultReasoningEffort: "high",
            reasoningParamMap: { high: "deep" }, reasoningTokenBudget: 1024, name: "sample",
          },
        });
        expect(model.name).toBe("sample");
        expect(model.reasoningEfforts).toBeUndefined();
        expect(model.defaultReasoningEffort).toBeUndefined();
        expect(model.reasoningParamMap).toBeUndefined();
        expect(model.reasoningTokenBudget).toBeUndefined();
        count++;
      }
    }
    expect(count).toBeGreaterThan(0);
  });
});

describe("sanitizeCatalogMeta", () => {
  it("清单声明与宿主可接收的字段保持一致", () => {
    expectTypeOf<CatalogModelMeta>().toEqualTypeOf<ReturnType<typeof sanitizeCatalogMeta>>();
  });

  it("保留合法字段、剔除非法形状", () => {
    expect(
      sanitizeCatalogMeta({
        name: "GPT-5",
        contextWindow: 400000,
        maxOutput: -1,
        vision: true,
        video: "yes",
        pdf: true,
        reasoningEfforts: ["low", " ", 3],
        reasoningParamMap: { max: "xhigh" },
        structuredOutput: true,
      }),
    ).toEqual({
      name: "GPT-5",
      contextWindow: 400000,
      vision: true,
      pdf: true,
      reasoningEfforts: ["low"],
      reasoningParamMap: { max: "xhigh" },
      structuredOutput: true,
    });
  });

  it("非法参数映射整体丢弃；空对象/数组/原始值 → 空 meta", () => {
    expect(sanitizeCatalogMeta({ reasoningParamMap: { max: 3 } })).toEqual({});
    expect(sanitizeCatalogMeta({ reasoningParamMap: {} })).toEqual({});
    expect(sanitizeCatalogMeta(null)).toEqual({});
    expect(sanitizeCatalogMeta([])).toEqual({});
    expect(sanitizeCatalogMeta("gpt-5")).toEqual({});
  });

  it("保留显式关闭、分组和空集合，清单不提供价格或自定义请求参数", () => {
    const meta = {
      name: " Model ", group: " General ", inputModalities: ["text", "image", "audio", "video", "document"],
      outputModalities: ["vector"], capabilities: ["tools", "parallelTools", "reasoning", "structuredOutput"],
      nativeCapabilities: [], maxInput: 80, maxOutput: 40, contextWindow: 100,
      reasoningEfforts: [" high ", "high", "deep"], defaultReasoningEffort: "deep",
      reasoningParamMap: { " deep ": " high " }, reasoningTokenBudget: 20,
      streaming: false, systemMessage: false, audio: false, webSearch: false, parallelTools: false,
    } satisfies CatalogModelMeta;
    const sanitized = sanitizeCatalogMeta({
      ...meta, source: "manual", dirty: true, id: "other", priceInput: 0, priceOutput: 1, priceCachedInput: 2,
      get customParameters() { throw new Error("unsupported field must not be read"); },
    });
    expect(sanitized).toEqual({
      ...meta, name: "Model", group: "General", reasoningEfforts: ["high", "deep"], reasoningParamMap: { deep: "high" },
    });
  });

  it("不转发继承的字段、异常数字、超限值或非法的档位与映射", () => {
    const raw = Object.assign(Object.create({ tools: true }), {
      contextWindow: 200, maxInput: 201, maxOutput: Infinity, reasoningTokenBudget: 2.5,
      reasoningEfforts: ["  ok ", "ok", "a".repeat(129), "bad\nname", "__proto__", "constructor", "prototype"],
      reasoningParamMap: { ["__proto__"]: "bad" }, defaultReasoningEffort: "missing",
    });
    expect(sanitizeCatalogMeta(raw)).toEqual({ contextWindow: 200, reasoningEfforts: ["ok"] });
    expect(sanitizeCatalogMeta({ contextWindow: Number.MAX_SAFE_INTEGER + 1, maxInput: 0.5, maxOutput: NaN })).toEqual({});
    expect(sanitizeCatalogMeta({ contextWindow: 32, maxInput: 16, maxOutput: 64 })).toEqual({ contextWindow: 32, maxInput: 16 });
  });
});

describe("matchModelCatalog（boot 装载）", () => {
  // 模拟 staged 插件的 default export 形态（对象插件 + 数据面属性）。
  const boot = {
    importPlugin: async () => ({
      name: "model-catalog",
      apply: () => {},
      matchModel: matchCatalogEntry,
      catalog: MODEL_CATALOG,
    }),
  };

  it("命中清单条目并净化 meta", async () => {
    const hit = await matchModelCatalog(boot, "gpt-5.1-mini");
    expect(hit?.id).toBe("gpt-5");
    expect(hit?.meta.contextWindow).toBe(400000);
    expect(hit?.meta.reasoningParamMap).toEqual({ max: "xhigh" });
  });

  it("未命中返回 meta 为空对象的结果（合并层按无覆盖处理）", async () => {
    const hit = await matchModelCatalog(boot, "totally-unknown");
    expect(hit).toBeUndefined();
  });

  it("插件缺席/装载失败 → undefined 降级", async () => {
    const failing = { importPlugin: async () => Promise.reject(new Error("missing")) };
    await expect(matchModelCatalog(failing, "gpt-5")).resolves.toBeUndefined();
    const noFace = { importPlugin: async () => ({ name: "other" }) };
    await expect(matchModelCatalog(noFace, "gpt-5")).resolves.toBeUndefined();
  });

  it("插件匹配或元数据读取失败时整条降级，不中断其他模型", async () => {
    const broken = { importPlugin: async () => ({ matchModel: () => { throw new Error("broken"); } }) };
    await expect(matchModelCatalog(broken, "sample")).resolves.toBeUndefined();
    const malformed = { importPlugin: async () => ({
      matchModel: () => ({ id: "sample", meta: { get vision() { throw new Error("bad value"); } } }),
    }) };
    await expect(matchModelCatalog(malformed, "sample")).resolves.toBeUndefined();
  });

  it("每次匹配都经 boot 装载（resolver 的 ESM 模块缓存保证幂等）", async () => {
    const importPlugin = vi.fn(boot.importPlugin);
    await matchModelCatalog({ importPlugin }, "gpt-5");
    await matchModelCatalog({ importPlugin }, "o3");
    expect(importPlugin).toHaveBeenCalledTimes(2);
  });
});

describe("mergeModelMeta", () => {
  it("清单已定义字段覆盖 cherry，未定义字段保留 cherry 值", () => {
    const merged = mergeModelMeta(
      { contextWindow: 128000, maxOutput: 16384, tools: true },
      { contextWindow: 400000, reasoning: true },
      "gpt-5",
    );
    expect(merged).toMatchObject({
      id: "gpt-5",
      source: "preset",
      contextWindow: 400000,
      maxOutput: 16384,
      tools: true,
      reasoning: true,
    });
  });

  it("两层皆无元数据 → 最小 fetch 对象（不误标 preset）", () => {
    expect(mergeModelMeta(undefined, undefined, "mystery")).toEqual({ id: "mystery", source: "fetch" });
    expect(mergeModelMeta(undefined, {}, "mystery")).toEqual({ id: "mystery", source: "fetch" });
  });

  it("仅清单命中也产出 preset 对象", () => {
    expect(mergeModelMeta(undefined, { vision: true }, "x")).toMatchObject({ source: "preset", vision: true });
  });

  it("旧布尔字段只修改预设对应项，显式关闭不会被组同步重新打开", () => {
    const preset = {
      inputModalities: ["text", "image", "video"], capabilities: ["tools", "parallelTools", "reasoning", "streaming"],
      nativeCapabilities: ["webSearch", "image"], outputModalities: ["text"], contextWindow: 1000, maxInput: 800,
    } satisfies CatalogModelMeta;
    const snapshot = structuredClone(preset);
    expect(mergeModelMeta(preset, {
      vision: false, pdf: true, audio: true, reasoning: false, streaming: false, webSearch: false, contextWindow: 600,
    }, "sample")).toMatchObject({
      inputModalities: ["text", "video", "audio", "document"], capabilities: ["tools", "parallelTools"], nativeCapabilities: ["image"],
      outputModalities: ["text"], contextWindow: 600, vision: false, reasoning: false, streaming: false, webSearch: false,
    });
    expect(mergeModelMeta(preset, { contextWindow: 600 }, "sample")).not.toHaveProperty("maxInput");
    expect(mergeModelMeta(preset, { tools: false }, "sample")).toMatchObject({
      tools: false, parallelTools: false, capabilities: ["reasoning", "streaming"],
    });
    expect(preset).toEqual(snapshot);
  });

  it("当前清单的能力分组优先于旧标记；未声明组仍由旧布尔决定", () => {
    const merged = mergeModelMeta(
      { vision: true, reasoning: true, webSearch: true },
      { inputModalities: [], capabilities: [], nativeCapabilities: [], tools: true, vision: true },
      "sample",
    );
    expect(merged).toMatchObject({ inputModalities: [], capabilities: [], nativeCapabilities: [],
      vision: false, tools: false, reasoning: false, webSearch: false });
    expect(mergeModelMeta(undefined, { tools: false }, "sample")).toEqual({ id: "sample", source: "preset", tools: false });
    expect(mergeModelMeta(undefined, { customParameters: { temperature: 0.9 } }, "sample"))
      .toEqual({ id: "sample", source: "fetch" });
  });

  it("清单的限制和默认级别超出已有预设时保留有效值", () => {
    const preset = {
      contextWindow: 200, maxInput: 180, maxOutput: 60, reasoningTokenBudget: 32,
      reasoningEfforts: ["low", "medium"], defaultReasoningEffort: "low",
    };
    const catalog = { maxInput: 250, maxOutput: 300, reasoningTokenBudget: 90, defaultReasoningEffort: "high" };
    expect(mergeModelMeta(preset, catalog, "sample")).toMatchObject(preset);
    expect(mergeModelMeta(preset, { maxOutput: 16 }, "sample")).not.toHaveProperty("reasoningTokenBudget");
  });
});

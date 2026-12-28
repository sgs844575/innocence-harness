import { describe, expect, it, vi } from "vitest";
import {
  mergeSettings, modelRequestSettings, unsupportedModelRequest, validateModelConfiguration, type HarnessSettings,
} from "@innocenceharness/harness-electron";
import { PRESET_MODELS } from "../../packages/harness-electron/src/modelPresets";
import { applySettingsPatch } from "./settingsPatchMutation";
import { createSettingsMutationGate } from "./settingsMutationGate";
import { createSettingsRecovery } from "./settingsRecovery";
import { secureSettingsUpdate } from "./settingsCredentials";
import { diffSettingsSnapshot, type ModelConfigurationChanges } from "../shared/settingsPatch";
import type { ModelInfo } from "../shared/ipc";

const settings = (): HarnessSettings => ({
  profiles: [
    { id: "p1", name: "One", kind: "openai", apiKey: "one", baseURL: "", enabled: true, models: [{ id: "m1", source: "manual" }] },
    { id: "p2", name: "Two", kind: "openai", apiKey: "two", baseURL: "", enabled: true, models: [{ id: "m2", source: "manual" }] },
  ],
  activeProfileId: "p1", activeModel: "m1", workspaceRoot: "", permissionMode: "ask",
});

describe("settings patch mutation", () => {
  it("edits only the selected model rates, preserving zero, the active model and later profile edits", () => {
    const current = settings();
    const target = current.profiles[1];
    target.models.push({ ...target.models[0], id: "m1", name: "Other", contextWindow: 4000 });
    const prices = { priceInput: 0, priceCachedInput: 0.5, priceOutput: 6 };
    const updated = applySettingsPatch(current, { modelRates: { profileId: "p2", modelId: "m1", prices } });
    expect(updated).toMatchObject({ activeProfileId: "p1", activeModel: "m1" });
    expect(updated.profiles[0].models[0].priceInput).toBeUndefined();
    expect(updated.profiles[1].models[1]).toMatchObject({ ...prices, name: "Other", contextWindow: 4000, dirty: true });
    expect(updated.profiles[1].apiKey).toBe(target.apiKey);
    expect(target.models[1]).not.toHaveProperty("priceInput");
    const cleared = applySettingsPatch(updated, { modelRates: { profileId: "p2", modelId: "m1", prices: {} } });
    const saved = JSON.parse(JSON.stringify(cleared.profiles[1].models[1]));
    for (const key of Object.keys(prices)) expect(saved).not.toHaveProperty(key);
  });

  it("rejects disappeared or ambiguous price targets and invalid or unrelated fields", () => {
    const patch = { profileId: "p1", modelId: "m1", prices: { priceInput: 1 } };
    const current = settings();
    for (const prices of [{ priceInput: -1 }, { priceInput: NaN }, { priceInput: Infinity }, { priceInput: 1, name: "invalid" }]) {
      expect(() => applySettingsPatch(current, { modelRates: { ...patch, prices } })).toThrow();
    }
    expect(() => applySettingsPatch(current, { modelRates: { ...patch, modelId: "gone" } })).toThrow();
    current.profiles[0].models.push({ ...current.profiles[0].models[0] });
    expect(() => applySettingsPatch(current, { modelRates: patch })).toThrow();
  });

  it("rebases independent stale profile patches on the latest committed state", () => {
    const first = applySettingsPatch(settings(), {
      providerProfiles: { updates: [{ id: "p1", changes: { name: "Renamed" } }] },
    });
    const second = applySettingsPatch(first, {
      providerProfiles: { updates: [{ id: "p2", changes: { baseURL: "https://example.invalid" } }] },
    });

    expect(second.profiles.find((profile) => profile.id === "p1")?.name).toBe("Renamed");
    expect(second.profiles.find((profile) => profile.id === "p2")?.baseURL).toBe("https://example.invalid");
  });

  it("keeps profiles added by a prior committed mutation when applying stale order", () => {
    const withAdded = applySettingsPatch(settings(), {
      providerProfiles: { updates: [{
        id: "p3",
        create: { id: "p3", name: "Three", kind: "google", apiKey: "", baseURL: "", enabled: true, models: [] },
      }] },
    });
    const rebased = applySettingsPatch(withAdded, {
      providerProfiles: { order: ["p2", "p1"] },
    });

    expect(rebased.profiles.map((profile) => profile.id)).toEqual(["p2", "p1", "p3"]);
  });

  it("includes provider credentials in regular diffs and applies their complete values", () => {
    const current = settings();
    const next = {
      ...current,
      profiles: current.profiles.map((profile) => profile.id === "p1"
        ? { ...profile, apiKey: "replacement-key" }
        : profile),
    };

    const patch = diffSettingsSnapshot(current, next);
    expect(patch.providerProfiles?.updates).toEqual([{
      id: "p1",
      changes: { apiKey: "replacement-key" },
    }]);
    expect(applySettingsPatch(current, patch).profiles.find((profile) => profile.id === "p1")?.apiKey)
      .toBe("replacement-key");
  });

  it("keeps a credential supplied when creating a profile", () => {
    const created = applySettingsPatch(settings(), {
      providerProfiles: { updates: [{
        id: "p3",
        create: {
          id: "p3",
          name: "Three",
          kind: "google",
          apiKey: "created-key",
          baseURL: "",
          enabled: true,
          models: [],
        },
      }] },
    });

    expect(created.profiles.find((profile) => profile.id === "p3")?.apiKey).toBe("created-key");
  });

  it("preserves independent plugin toggles from the same stale renderer snapshot", async () => {
    const current: HarnessSettings = { ...settings(), pluginToggles: { first: true, second: true } };
    const firstSnapshot: HarnessSettings = { ...current, pluginToggles: { first: false, second: true } };
    const secondSnapshot: HarnessSettings = { ...current, pluginToggles: { first: true, second: false } };
    const gate = createSettingsMutationGate();
    let committed: HarnessSettings = current;

    const firstPatch = diffSettingsSnapshot(current, firstSnapshot);
    const secondPatch = diffSettingsSnapshot(current, secondSnapshot);
    expect(firstPatch).toMatchObject({ pluginToggleChanges: { first: false } });
    expect(firstPatch).not.toHaveProperty("pluginToggles");
    expect(secondPatch).toMatchObject({ pluginToggleChanges: { second: false } });

    const firstCommit = gate.enqueue(async () => { committed = applySettingsPatch(committed, firstPatch); });
    const secondCommit = gate.enqueue(async () => { committed = applySettingsPatch(committed, secondPatch); });
    await Promise.all([firstCommit, secondCommit]);

    expect(committed.pluginToggles).toEqual({ first: false, second: false });
  });
});

describe("按服务和模型保存配置", () => {
  const target = { profileId: "p1", modelId: "m1" };
  const edit = (changes: ModelConfigurationChanges, expected?: ModelConfigurationChanges) => ({
    modelConfiguration: { op: "edit" as const, ...target, changes, expected },
  });
  const add = (models: ModelInfo[]) => ({
    modelConfiguration: { op: "add" as const, profileId: "p1", models },
  });
  it("新增和导入均跟随模型，不让旧全局档位挤占小输出上限", () => {
    const current = settings();
    current.reasoningEffort = "high";
    current.profiles[0].apiFormat = "messages";
    const added = applySettingsPatch(current, add([
      { id: "short", source: "manual", maxOutput: 512 },
      { id: "imported", source: "fetch", maxOutput: 512 },
      { id: "preset", source: "preset", reasoning: true, defaultReasoningEffort: "low" },
    ]));
    const profile = mergeSettings(JSON.parse(JSON.stringify(added))).profiles[0];
    for (const id of ["short", "imported"]) {
      const options = modelRequestSettings(profile, id, added.reasoningEffort);
      expect(options.reasoningEffort).toBeUndefined();
      expect(unsupportedModelRequest(profile, options)).toBe(false);
    }
    expect(modelRequestSettings(profile, "preset", added.reasoningEffort).reasoningEffort).toBe("low");
    expect(modelRequestSettings(profile, "m1", added.reasoningEffort).reasoningEffort).toBe("high");
  });
  it("确认删除只移除所选模型，保留并发新增和另一服务的同名模型", () => {
    const current = settings();
    const remove = { modelConfiguration: { op: "remove" as const, ...target } };
    current.profiles[0].models.push({ id: "later", source: "manual", priceInput: 0 });
    current.profiles[1].models.push({ id: "m1", source: "manual" });
    const updated = applySettingsPatch(current, remove);
    expect(updated.activeModel).toBe("later");
    expect(updated.profiles[0].models).toMatchObject([{ id: "later", priceInput: 0 }]);
    expect(updated.profiles[1].models.map((m) => m.id)).toEqual(["m2", "m1"]);
    expect(() => applySettingsPatch(updated, remove)).toThrow();
    expect(() => applySettingsPatch(current, { ...remove, modelRates: { ...target, prices: {} } })).toThrow();
    current.profiles[0].models.push({ id: "m1", source: "manual" });
    expect(() => applySettingsPatch(current, remove)).toThrow();
  });
  it("只切换当前模型的思考档位，保留预设来源、其他服务与旧设置", () => {
    const current = settings();
    current.reasoningEffort = "max";
    const model: ModelInfo = { id: "m1", source: "preset", reasoning: true, reasoningEfforts: ["low", "high"] };
    for (const profile of current.profiles) profile.models = [{ ...model }];
    const changed = applySettingsPatch(current, edit({ selectedReasoningEffort: "high" }, { selectedReasoningEffort: null }));
    expect(changed.profiles[0].models[0]).toMatchObject({ ...model, selectedReasoningEffort: "high" });
    expect(changed.profiles[0].models[0].dirty).toBeUndefined();
    expect(changed.profiles[1].models[0].selectedReasoningEffort).toBeUndefined();
    expect(changed.reasoningEffort).toBe("max");
    expect(() => applySettingsPatch(changed, edit({ selectedReasoningEffort: "max" }))).toThrow("Invalid model configuration");
    expect(() => applySettingsPatch(changed, edit({ selectedReasoningEffort: "low" }, { selectedReasoningEffort: null })))
      .toThrow("Model configuration changed");
    const reset = applySettingsPatch(changed, edit({ selectedReasoningEffort: "" }));
    expect(mergeSettings(JSON.parse(JSON.stringify(reset))).profiles[0].models[0].selectedReasoningEffort).toBe("");
    const removed = applySettingsPatch(changed, edit({ reasoningEfforts: ["low"] }));
    expect(removed.profiles[0].models[0].selectedReasoningEffort).toBe("");
  });

  it("缩小输出时不再继承超限的旧偏好，拒绝过期选择并保留可用的映射", () => {
    const current = settings();
    current.reasoningEffort = "high";
    current.profiles[0].apiFormat = "messages";
    current.profiles[0].models[0].maxOutput = 4096;
    const reduced = applySettingsPatch(current, edit({ maxOutput: 512 }));
    const config = (state: HarnessSettings) => modelRequestSettings(state.profiles[0], "m1", state.reasoningEffort);
    expect(config(current).reasoningEffort).toBe("high");
    expect(config(reduced).reasoningEffort).toBeUndefined();
    expect(unsupportedModelRequest(reduced.profiles[0], config(reduced))).toBe(false);
    expect(() => applySettingsPatch(reduced, edit({ selectedReasoningEffort: "high" }))).toThrow("Invalid model configuration");
    const mapped = applySettingsPatch(reduced, edit({ reasoningParamMap: { high: "high" }, selectedReasoningEffort: "high" }));
    expect(config(mapped).reasoningEffort).toBe("high");
    expect(unsupportedModelRequest(mapped.profiles[0], config(mapped))).toBe(false);
  });
  it("导入时按最终继承的上限和档位校验，重启不再改变有效配置", () => {
    const current = settings();
    const [service, id, preset] = Object.entries(PRESET_MODELS)
      .flatMap(([name, table]) => Object.entries(table).map(([key, meta]) => [name, key, meta] as const))
      .find(([, , meta]) => meta.defaultReasoningEffort && meta.reasoningEfforts?.length && meta.maxOutput && meta.contextWindow)!;
    current.profiles[0].name = service;
    const base: ModelInfo = { id, source: "preset" };
    const changed = applySettingsPatch(current, add([{ ...base, reasoningEfforts: ["custom"] }]));
    const model = changed.profiles[0].models[1];
    expect(model.defaultReasoningEffort).toBeUndefined();
    expect(validateModelConfiguration(model)).toBeUndefined();
    expect(mergeSettings(JSON.parse(JSON.stringify(changed)))).toEqual(changed);
    expect(applySettingsPatch(changed, {
      modelConfiguration: { op: "edit", profileId: "p1", modelId: id, changes: { name: "自定义" } },
    }).profiles[0].models[1].name).toBe("自定义");
    for (const patch of [
      { defaultReasoningEffort: "unsupported" },
      { maxOutput: preset.contextWindow! + 1 },
      { maxInput: preset.contextWindow! + 1 },
      { reasoningTokenBudget: preset.maxOutput! + 1 },
    ]) {
      const invalid = { ...base, ...patch };
      expect(() => applySettingsPatch(current, add([invalid]))).toThrow();
      const restored = mergeSettings({ ...current, profiles: [{ ...current.profiles[0], models: [invalid] }] });
      expect(validateModelConfiguration(restored.profiles[0].models[0])).toBeUndefined();
      expect(mergeSettings(JSON.parse(JSON.stringify(restored)))).toEqual(restored);
    }
  });
  const sample: ModelInfo = {
    id: "custom", source: "manual", name: "Local", group: "Development",
    inputModalities: ["text", "image", "document"], outputModalities: ["text", "image"],
    capabilities: ["tools", "parallelTools", "reasoning", "streaming", "systemMessage", "structuredOutput"],
    nativeCapabilities: ["tools", "image", "webSearch"],
    reasoningEfforts: ["off", "low", "deep"], defaultReasoningEffort: "deep",
    reasoningParamMap: { deep: "extended" }, reasoningTokenBudget: 1536,
    contextWindow: 4096, maxInput: 3500, maxOutput: 3000, priceInput: 0,
    customParameters: { temperature: 0, extra: { tags: ["review", true, null] } },
  };

  it("同批添加和导入均保留明确设置，序列化、回读后不更改活动目标", () => {
    const current = settings();
    const imported: ModelInfo = { id: "remote", source: "fetch", tools: false, priceOutput: 0 };
    const saved = applySettingsPatch(current, add([sample, imported]));
    const roundTrip = applySettingsPatch(JSON.parse(JSON.stringify(saved)), {});
    expect(roundTrip).toMatchObject({ activeProfileId: "p1", activeModel: "m1" });
    expect(roundTrip.profiles[0].models).toMatchObject([
      { id: "m1" }, { ...sample, dirty: true }, imported,
    ]);
    expect(roundTrip).not.toHaveProperty("modelConfiguration");
    expect(current.profiles[0].models).toHaveLength(1);
  });

  it("写入失败不污染内存，成功重启保留模型配置且不会重写凭据和设置", async () => {
    const gate = createSettingsMutationGate();
    let current = settings();
    current.profiles = [{ ...current.profiles[0], apiKey: "", apiKeyRef: "keys/existing" }];
    let disk = JSON.stringify(current);
    const store = {
      read: vi.fn(async () => "saved-fixture"),
      write: vi.fn(async () => "unused"),
      delete: vi.fn(async () => undefined),
    };
    const persist = vi.fn(async (value: HarnessSettings) => { disk = JSON.stringify(value); });
    const recovery = createSettingsRecovery({
      gate, credentials: async () => store, read: async () => disk,
      publish: (value) => { current = value; }, persist, onRecovered: vi.fn(), logError: vi.fn(),
    });
    await recovery.initialize();
    const save = () => gate.enqueue(async () => {
      const next = applySettingsPatch(current, add([sample]));
      current = await secureSettingsUpdate(current, next, store, recovery.persist);
    });
    persist.mockRejectedValueOnce(new Error("write failed"));
    await expect(save()).rejects.toThrow();
    expect(current.profiles[0].models).toHaveLength(1);
    expect(JSON.parse(disk).profiles[0].models).toHaveLength(1);
    await save();
    expect(disk.includes("saved-fixture")).toBe(false);
    await recovery.initialize();
    expect(current.profiles[0].models[1]).toMatchObject(sample);
    expect(current.profiles[0].apiKey === "saved-fixture").toBe(true);
    expect(persist).toHaveBeenCalledTimes(2);
    expect(store.write).not.toHaveBeenCalled();
    expect(store.delete).not.toHaveBeenCalled();
  });

  it("在提交队列最新值上合并字段，保留另一个服务、密钥、价格和并发添加", async () => {
    let latest = settings();
    latest.profiles[1].models.push({ id: "m1", source: "manual", name: "Other" });
    const patch = edit({ name: "Edited", maxInput: 1000 }, { name: null, maxInput: null });
    const gate = createSettingsMutationGate();
    const first = gate.enqueue(async () => {
      latest = applySettingsPatch(latest, { providerProfiles: { updates: [{ id: "p1", changes: { apiKey: "latest" } }] } });
      latest = applySettingsPatch(latest, { modelRates: { ...target, prices: { priceInput: 0, priceOutput: 3 } } });
      latest = applySettingsPatch(latest, add([sample]));
    });
    const second = gate.enqueue(async () => { latest = applySettingsPatch(latest, patch); });
    await Promise.all([first, second]);
    expect(latest.profiles[0]).toMatchObject({
      apiKey: "latest",
      models: [{ id: "m1", name: "Edited", priceInput: 0, priceOutput: 3, dirty: true, maxInput: 1000 }, sample],
    });
    expect(latest.profiles[1].models[1]).toMatchObject({ name: "Other" });
  });

  it("空集合、关闭、零价和字段清除有不同含义，清空组时清除旧投影", () => {
    const current = applySettingsPatch(settings(), edit({
      inputModalities: ["text", "image"], capabilities: ["tools"], nativeCapabilities: ["webSearch"],
      customParameters: { extra: [null] }, maxOutput: 64, priceInput: 0,
    }));
    const disabled = applySettingsPatch(current, edit({
      inputModalities: [], capabilities: [], nativeCapabilities: [], maxOutput: null, customParameters: null,
    }, { customParameters: { extra: [null] } }));
    expect(disabled.profiles[0].models[0]).toMatchObject({
      inputModalities: [], capabilities: [], nativeCapabilities: [], vision: false, tools: false, webSearch: false, priceInput: 0,
    });
    const reset = applySettingsPatch(disabled, edit({ inputModalities: null, capabilities: null, nativeCapabilities: null }));
    const row = JSON.parse(JSON.stringify(reset.profiles[0].models[0]));
    for (const key of ["inputModalities", "capabilities", "nativeCapabilities", "vision", "tools", "webSearch", "maxOutput", "customParameters"]) {
      expect(row).not.toHaveProperty(key);
    }
    expect(row.priceInput).toBe(0);
    expect(current.profiles[0].models[0].customParameters).toEqual({ extra: [null] });
  });

  it("修改旧布尔字段时保留同组内其余声明，不接受无效的并行工具组合", () => {
    const current = applySettingsPatch(settings(), edit({
      inputModalities: ["text", "image", "audio"], capabilities: ["tools", "streaming"],
    }));
    expect(() => applySettingsPatch(current, edit({ tools: false, parallelTools: true }))).toThrow();
    const updated = applySettingsPatch(current, edit({ vision: false, streaming: false }));
    expect(updated.profiles[0].models[0]).toMatchObject({
      inputModalities: ["text", "audio"], capabilities: ["tools"], vision: false, streaming: false,
    });
  });

  it("不允许在同一次保存中混入相同模型的全量替换或定价操作", () => {
    const current = settings();
    const patch = edit({ name: "Edited" });
    expect(() => applySettingsPatch(current, {
      ...patch, providerProfiles: { updates: [{ id: "p1", changes: { models: [{ id: "m1", source: "manual" }] } }] },
    })).toThrow();
    expect(() => applySettingsPatch(current, {
      ...patch, modelRates: { ...target, prices: { priceInput: 1 } },
    })).toThrow();
    expect(applySettingsPatch(current, {
      ...patch, providerProfiles: { updates: [{ id: "p1", changes: { name: "Current" } }] },
      modelRates: { profileId: "p2", modelId: "m2", prices: { priceInput: 1 } },
    }).profiles).toMatchObject([{ name: "Current", models: [{ name: "Edited" }] }, { models: [{ priceInput: 1 }] }]);
  });

  it("拒绝字段冲突、目标丢失或不唯一，失败不污染后续提交", async () => {
    const current = settings();
    const gate = createSettingsMutationGate();
    const conflict = gate.enqueue(async () => applySettingsPatch(current, edit({ name: "stale" }, { name: "other" })));
    const valid = gate.enqueue(async () => applySettingsPatch(current, edit({ name: "new" })));
    await expect(conflict).rejects.toThrow();
    await expect(valid).resolves.toMatchObject({ profiles: [expect.objectContaining({
      models: [expect.objectContaining({ name: "new" })],
    }), expect.any(Object)] });
    for (const missing of [{ profileId: "gone" }, { modelId: "gone" }]) {
      const mutation = { ...edit({ name: "new" }).modelConfiguration, ...missing };
      expect(() => applySettingsPatch(current, { modelConfiguration: mutation })).toThrow();
    }
    current.profiles[0].models.push({ id: "m1", source: "manual" });
    expect(() => applySettingsPatch(current, edit({ name: "new" }))).toThrow();
    current.profiles.push({ ...current.profiles[0] });
    expect(() => applySettingsPatch(current, add([sample]))).toThrow();
  });

  it("批量导入全量校验，任一冲突、非法值或危险键都不改变现有配置", () => {
    const current = settings();
    for (const invalid of [
      { id: "m1" }, { id: sample.id }, { id: " " }, { id: " padded " }, { source: "foreign" }, { dirty: "true" },
      { priceInput: -1 }, { priceCachedInput: Infinity }, { priceOutput: NaN }, { maxInput: 4097 },
      { customParameters: { nested: { authorization: "sensitive-fixture" } } }, { apiKey: "sensitive-fixture" },
    ]) {
      const batch = add([sample, { ...sample, id: "second", ...invalid } as ModelInfo]);
      expect(() => applySettingsPatch(current, batch)).toThrow(/^(Invalid model configuration|Duplicate model identifier)$/);
    }
    expect(current).toEqual(settings());
  });

  it("仅允许已知配置字段，拒绝篡改身份、无效组合以及危险参数", () => {
    const current = settings();
    for (const changes of [
      {}, { id: "m3" }, { source: "preset" }, { dirty: false }, { apiKey: "sensitive-fixture" }, { priceOutput: -1 },
      { maxOutput: 1.5 }, { maxInput: 12, contextWindow: 5 }, { inputModalities: ["invalid"] },
      { customParameters: { model: "sensitive-fixture" } }, { customParameters: { headers: { nested: "sensitive-fixture" } } },
      JSON.parse('{"__proto__":{"other":true}}'),
    ]) {
      expect(() => applySettingsPatch(current, edit(changes))).toThrow("Invalid model configuration");
    }
    expect(current).toEqual(settings());
  });

  it("不接受空批次、错误操作、混杂结构及未修改字段的冲突条件", () => {
    const current = settings();
    const valid = edit({ name: "valid" }).modelConfiguration;
    for (const mutation of [
      null, [], add([]).modelConfiguration, { ...valid, op: "remove" }, { ...valid, models: [sample] },
      { ...add([sample]).modelConfiguration, changes: { priceInput: 4 } },
      { ...valid, changes: { name: undefined } }, { ...valid, expected: { group: null } },
    ]) {
      expect(() => applySettingsPatch(current, { modelConfiguration: mutation as never })).toThrow("Invalid model configuration");
    }
    expect(current).toEqual(settings());
  });
});

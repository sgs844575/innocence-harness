import { describe, expect, it } from "vitest";
import { PROVIDER_PRESET_MIRROR, type ModelInfo, type ProviderProfile } from "../../../../shared/ipc";
import {
  createDraft, isDraftGroupOverridden, matchDraft, parseParameters, prepareMutation, restoreDraftGroup,
  restoreDraftReasoning, updateDraft, validReasoningLevel, type ModelDraft, type ModelEditorContext,
} from "./modelEditorState";

const profile: ProviderProfile = {
  id: "local", name: "Local", kind: PROVIDER_PRESET_MIRROR[0].kind, apiKey: "", baseURL: "", enabled: true,
  apiFormat: "chat-completions", models: [],
};
const add: ModelEditorContext = { mode: "add", profile };
const edit = (values: Partial<ModelInfo> = {}): ModelEditorContext => {
  const model: ModelInfo = { id: "m", source: "manual", ...values };
  return { mode: "edit", model, profile: { ...profile, models: [model] } };
};
const form = (changes: Partial<ModelDraft>, context = add) =>
  updateDraft(createDraft(context), { id: "m", ...changes });
const prepare = (changes: Partial<ModelDraft>, context = add) => prepareMutation(context, form(changes, context), []);

describe("按模型与服务锁定增量修改", () => {
  it("仅显示缺省，不把缺省的能力与额度写进手动模型", () => {
    const draft = form({ id: "  mixed  ", name: " Test ", priceInput: "0", priceCachedInput: ".5" });
    expect(draft.capabilities).toEqual(["tools", "streaming", "systemMessage"]);
    expect(draft.reasoningEfforts).toEqual(["low", "high", "max"]);
    expect(prepareMutation(add, draft, []).mutation).toEqual({
      op: "add", profileId: "local",
      models: [{ id: "mixed", name: "Test", source: "manual", dirty: true, priceInput: 0, priceCachedInput: 0.5 }],
    });
  });

  it("未改不写，清空和未知比较值用 null，旧布尔与隐藏能力保持", () => {
    const context = edit({
      tools: false, vision: false, audio: true, webSearch: true, name: "Old", priceInput: 0,
      outputModalities: ["vector"], customParameters: { options: [true, null], temperature: 0 },
    });
    const draft = createDraft(context);
    expect(draft.inputModalities).toEqual(["text", "audio"]);
    expect(draft.capabilities).not.toContain("tools");
    expect(draft.nativeCapabilities).toEqual(["webSearch"]);
    expect(prepareMutation(context, draft, [])).toEqual({});
    expect(prepare({ customParameters: '{"temperature":0,"options":[true,null]}', priceInput: "0.0" }, context)).toEqual({});
    expect(prepare({ id: "other", name: " ", priceInput: "", maxInput: "007", customParameters: "" }, context).mutation).toEqual({
      op: "edit", profileId: "local", modelId: "m",
      changes: { name: null, priceInput: null, maxInput: 7, customParameters: null },
      expected: { name: "Old", priceInput: 0, maxInput: null, customParameters: context.model!.customParameters },
    });
    expect(prepareMutation({ ...context, profile: { ...context.profile, id: "other" } }, draft, []).issue).toBeTruthy();
  });

  it("拒绝空白与同一服务的重复模型，不接管另一服务的同名模型", () => {
    expect(prepare({ id: " " }).issue?.key).toBe("idRequired");
    expect(prepare({ id: " m " }, { ...add, profile: edit().profile }).issue?.key).toBe("duplicate");
    expect(prepare({}).mutation?.op).toBe("add");
  });

  it("草稿输入不能篡改锁定的目标及原始快照", () => {
    const context = edit({ name: "Original" });
    const draft = form({ name: "New", initial: { ...context.model!, name: "Changed" }, profileId: "other" }, context);
    expect(prepareMutation(context, draft, []).mutation).toMatchObject({
      profileId: "local", modelId: "m", changes: { name: "New" }, expected: { name: "Original" },
    });
  });

  it("匹配结果只补空缺，切换标识清除旧命中且不接受迟到响应", () => {
    const preset: ModelInfo = {
      id: "m", source: "preset", name: "Match", priceInput: 3, priceOutput: 2,
      inputModalities: ["text", "image"], capabilities: ["reasoning"], reasoningEfforts: ["deep"],
      defaultReasoningEffort: "deep", reasoningParamMap: { deep: "high" }, maxOutput: 2048,
    };
    const draft = matchDraft(form({ priceInput: "0", name: "", inputModalities: [] }), preset);
    expect(draft).toMatchObject({ name: "", priceInput: "0", priceOutput: "2", inputModalities: [], maxOutput: "2048" });
    const saved = prepareMutation(add, draft, []).mutation;
    if (saved?.op !== "add") throw new Error("Missing model");
    expect(saved.models[0]).toMatchObject({ id: "m", source: "manual", priceInput: 0, priceOutput: 2, vision: false });
    expect(saved.models[0]).not.toHaveProperty("name");
    const changed = updateDraft(draft, { id: "next" });
    expect(matchDraft(changed, preset)).toBe(changed);
    expect(changed).toMatchObject({ priceInput: "0", priceOutput: "", inputModalities: [], maxOutput: "",
      reasoningParamMap: {}, defaultReasoningEffort: "" });
    expect(changed.capabilities).not.toContain("reasoning");
  });
});

describe("能力和思考", () => {
  it("独立保留原生与非界面声明，区分空集合和恢复默认", () => {
    const context = edit({
      inputModalities: ["text", "image"], vision: true, nativeCapabilities: ["tools"],
      capabilities: ["embedding", "computerUse", "rerank"], outputModalities: ["vector"],
    });
    const draft = form({ inputModalities: [], capabilities: ["parallelTools"], outputModalities: ["text"] }, context);
    expect(draft.capabilities).toEqual(expect.arrayContaining(["tools", "parallelTools", "embedding", "computerUse", "rerank"]));
    expect(draft.outputModalities).toContain("vector");
    expect(updateDraft(draft, { capabilities: ["parallelTools"] }).capabilities).not.toContain("parallelTools");
    expect(draft.nativeCapabilities).toEqual(["tools"]);
    expect(prepareMutation(context, draft, []).mutation).toMatchObject({ changes: { inputModalities: [] } });
    expect(isDraftGroupOverridden(draft, "inputModalities")).toBe(true);
    const reset = restoreDraftGroup(draft, "inputModalities");
    expect(isDraftGroupOverridden(reset, "inputModalities")).toBe(false);
    expect(reset.inputModalities).toEqual(["text"]);
    expect(prepareMutation(context, reset, []).mutation).toMatchObject({ changes: { inputModalities: null } });
  });

  it("编辑时迟到的预设只用于恢复指定组，保留其余修改", () => {
    const context = edit({ capabilities: [], maxInput: 500, vision: false, source: "preset", dirty: true });
    const draft = form({ name: "New", maxInput: "128" }, context);
    const preset: ModelInfo = { id: "m", source: "preset", name: "Default", capabilities: ["tools"], maxInput: 999, vision: true };
    const match = matchDraft(draft, preset);
    expect(match).toMatchObject({ capabilities: [], name: "New", maxInput: "128", inputModalities: ["text"] });
    const reset = restoreDraftGroup(match, "capabilities");
    expect(prepareMutation(context, reset, []).mutation).toEqual({
      op: "edit", profileId: "local", modelId: "m", changes: { name: "New", maxInput: 128, capabilities: ["tools"] },
      expected: { name: null, maxInput: 500, capabilities: [] },
    });
  });

  it("旧模型未声明的组仍可主动采用匹配预设，不主动恢复则不写入", () => {
    const context = edit();
    const draft = matchDraft(createDraft(context), { id: "m", source: "preset", inputModalities: ["text", "image"] });
    expect(prepareMutation(context, draft, [])).toEqual({});
    expect(isDraftGroupOverridden(draft, "inputModalities")).toBe(true);
    const reset = restoreDraftGroup(draft, "inputModalities");
    expect(prepareMutation(context, reset, []).mutation).toMatchObject({
      changes: { inputModalities: ["text", "image"] }, expected: { inputModalities: null },
    });
  });

  it("恢复只带旧布尔的预设时，不把省略的能力固化为关闭", () => {
    const context = edit({ vision: false, video: true, selectedReasoningEffort: "high" });
    const draft = matchDraft(createDraft(context), { id: "m", source: "preset", vision: true });
    expect(draft.capabilities).toContain("reasoning");
    expect(prepareMutation(context, restoreDraftGroup(draft, "inputModalities"), []).mutation).toEqual({
      op: "edit", profileId: "local", modelId: "m", changes: { vision: true, video: null },
      expected: { vision: false, video: true },
    });
  });

  it("移除档位清理映射和默认选择，关闭思考时清空旧设置", () => {
    const context = edit({
      capabilities: ["reasoning"], reasoningEfforts: ["low", "deep"], selectedReasoningEffort: "deep",
      defaultReasoningEffort: "deep", reasoningParamMap: { deep: "high" }, reasoningTokenBudget: 2048,
    });
    context.profile.apiFormat = "messages";
    const changed = form({ reasoningEfforts: ["low"] }, context);
    expect(changed).toMatchObject({ reasoningParamMap: {}, defaultReasoningEffort: "" });
    expect(prepareMutation(context, changed, []).mutation).toMatchObject({
      changes: { reasoningEfforts: ["low"], selectedReasoningEffort: "", defaultReasoningEffort: null, reasoningParamMap: null },
    });
    for (const draft of [restoreDraftReasoning(changed), updateDraft(changed, { capabilities: [] })]) {
      expect(prepareMutation(context, draft, []).mutation).toMatchObject({
        changes: { defaultReasoningEffort: null, reasoningEfforts: null, reasoningParamMap: null, reasoningTokenBudget: null },
      });
    }
  });
});

describe("按实际请求配置校验", () => {
  it.each(["0", "-1", "3.2", "1e6", "9007199254740992"])("拒绝不合法的 token 数量 %s", (maxInput) => {
    expect(prepare({ maxInput }).issue).toEqual({ tab: "identity", field: "maxInput", key: "positive" });
  });

  it("独立输入和输出限制可同时等于窗口，价格可留空或明确为零", () => {
    expect(prepare({ contextWindow: "40", maxInput: "40", maxOutput: "40" }).mutation?.op).toBe("add");
    expect(prepare({ contextWindow: "40", maxOutput: "41" }).issue?.key).toBe("tooLarge");
    expect(prepare({ priceOutput: "-0.1" }).issue).toEqual({ tab: "identity", field: "priceOutput", key: "badRate" });
  });

  it("无效、重复、全为关闭的档位不写入，移除映射空值", () => {
    for (const level of ["", "default", "PROTOTYPE", "__proto__", "a\u0000b", "a".repeat(129)]) {
      expect(validReasoningLevel(level)).toBe(false);
    }
    const capabilities: ModelDraft["capabilities"] = ["reasoning"];
    expect(prepare({ capabilities, reasoningEfforts: ["off", "none"] }).issue?.key).toBe("noLevels");
    expect(prepare({ capabilities, reasoningEfforts: ["Deep", "deep"] }).issue?.key).toBe("badLevel");
    expect(prepare({ capabilities, reasoningParamMap: { low: "invalid\u0000" } }).issue).toMatchObject({
      field: "reasoningParamMap", level: "low", key: "badLevel",
    });
    const saved = prepare({ capabilities, reasoningParamMap: { max: " extended ", low: " " } }).mutation;
    if (saved?.op !== "add") throw new Error("Missing model");
    expect(saved.models[0].reasoningParamMap).toEqual({ max: "extended" });
  });

  it("所有可切换的档位均校验协议，映射值优先，允许协议支持的自定义值", () => {
    const draft = form({ capabilities: ["reasoning"], reasoningEfforts: ["off", "low", "deep"], defaultReasoningEffort: "low" });
    const context: ModelEditorContext = { ...add, profile: { ...profile, apiFormat: "native-generative" } };
    expect(prepareMutation(context, draft, []).issue).toEqual({
      tab: "thinking", field: "reasoningParamMap", level: "deep", key: "effortUnsupported",
    });
    const mapped = (value: string) => prepareMutation(context, updateDraft(draft, { reasoningParamMap: { deep: value } }), []);
    expect(mapped("max").issue?.key).toBe("effortUnsupported");
    expect(mapped("high").mutation?.op).toBe("add");
  });

  it("预算校验覆盖接口类型、最小值、旧种类推导、输出和窗口", () => {
    const withBudget = (apiFormat: ProviderProfile["apiFormat"], reasoningTokenBudget: string, maxOutput?: string) =>
      prepare({ capabilities: ["reasoning"], reasoningTokenBudget, maxOutput, contextWindow: "2048" },
        { ...add, profile: { ...profile, kind: PROVIDER_PRESET_MIRROR[1].kind, apiFormat } });
    expect(withBudget("responses", "1024").issue?.key).toBe("budgetUnsupported");
    expect(withBudget("messages", "1023").issue?.key).toBe("budgetRange");
    expect(withBudget(undefined, "1023").issue?.key).toBe("budgetRange");
    expect(withBudget("messages", "1024", "1024").issue?.key).toBe("budgetRange");
    expect(withBudget("messages", "1024", "1025").mutation?.op).toBe("add");
    expect(withBudget("native-generative", "1").mutation?.op).toBe("add");
    expect(withBudget("native-generative", "2049").issue?.key).toBe("badBudget");
    expect(withBudget("messages", "", "1024").issue).toMatchObject({ field: "maxOutput", key: "budgetRange" });
  });

  it("不能通过映射到关闭绕过无默认级别请求的预算约束", () => {
    expect(prepare({
      capabilities: ["reasoning"], reasoningTokenBudget: "50", reasoningEfforts: ["deep"],
      reasoningParamMap: { deep: "off" },
    }).issue?.key).toBe("budgetUnsupported");
  });

  it("固定级别的预设可单独编辑名称，也可通过明确配置启用协议校验", () => {
    const context = edit({
      source: "preset", reasoningEffortFixed: true, capabilities: ["reasoning"], maxOutput: 512,
    });
    context.profile.apiFormat = "messages";
    expect(prepare({ name: "Updated" }, context).mutation).toMatchObject({ changes: { name: "Updated" } });
    expect(prepare({ reasoningEfforts: ["high"] }, context).issue?.key).toBe("budgetRange");
    expect(prepare({ reasoningEfforts: [] }, context).issue?.key).toBe("noLevels");
  });

  it("智能填充与批量导入按固定档位校验，写入命令不包含只读标记", () => {
    const preset: ModelInfo = { id: "m", source: "preset", capabilities: ["reasoning"], maxOutput: 512, reasoningEffortFixed: true };
    const target: ProviderProfile = { ...profile, apiFormat: "messages" };
    const adding: ModelEditorContext = { mode: "add", profile: target };
    const importing: ModelEditorContext = { mode: "import", profile: target, candidates: [preset] };
    for (const result of [
      prepareMutation(adding, matchDraft(form({}, adding), preset), []),
      prepareMutation(importing, createDraft(importing), ["m"]),
    ]) {
      expect(result.issue).toBeUndefined();
      expect(result.mutation).toMatchObject({ op: "add", models: [{ id: "m", maxOutput: 512 }] });
      expect(JSON.stringify(result.mutation)).not.toContain("reasoningEffortFixed");
    }
  });

  it("按页内顺序定位首个错误，即使窗口改变导致未改的上限失效", () => {
    expect(prepare({ contextWindow: "10", priceOutput: "-1", customParameters: "null" }, edit({ maxInput: 100 })).issue)
      .toEqual({ tab: "identity", field: "maxInput", key: "tooLarge" });
  });

  it("参数支持嵌套与空值，拒绝所有保留键且不回显原文", () => {
    expect(parseParameters(" ")).toEqual({});
    const params = { temperature: 0, data: [true, false, "anything", null, { extra: 2 }] };
    expect(parseParameters(JSON.stringify(params))).toEqual({ value: params });
    for (const raw of ["{", "[]", "1", "null", '{"value":1e999}']) expect(parseParameters(raw)).toEqual({ error: "invalidJson" });
    for (const key of ["__proto__", "authorization", "api-key", "max_completion_tokens", "stream", "model", "reasoning"]) {
      const customParameters = JSON.stringify({ nested: [{ [key]: "sensitive" }] });
      expect(parseParameters(customParameters)).toEqual({ error: "unsafe" });
      expect(prepare({ customParameters })).toEqual({ issue: { tab: "params", field: "customParameters", key: "unsafe" } });
    }
  });
});

describe("整批导入", () => {
  const batch = (...candidates: ModelInfo[]): ModelEditorContext => ({ mode: "import", profile: edit().profile, candidates });
  it("拒绝选择空白、过期或已保存的标识，首个候选优先且去重", () => {
    const context = batch({ id: "m", source: "fetch" }, { id: " new ", source: "preset" }, { id: "new", source: "fetch" });
    const draft = createDraft(context);
    expect(prepareMutation(context, draft, []).issue?.key).toBe("needSelection");
    expect(prepareMutation(context, draft, ["new", "deleted"]).issue?.field).toBe("selection");
    expect(prepareMutation(context, draft, ["new", "m"]).issue?.key).toBe("duplicate");
    expect(prepareMutation(context, draft, ["new", " new "]).mutation).toEqual({
      op: "add", profileId: "local", models: [{ id: "new", source: "preset" }],
    });
  });

  it("合并旧布尔、空组、零价和服务字段，不传只读提示，各模型持有独立参数", () => {
    const context = batch(
      { id: "one", source: "preset", tools: false, vision: false, priceInput: 0, reasoningEffortFixed: true },
      { id: "two", source: "fetch", priceOutput: 1, outputModalities: [], capabilities: [], nativeCapabilities: [] },
    );
    const draft = form({
      priceInput: "1", priceOutput: "2", inputModalities: ["text", "image", "audio"], outputModalities: ["text"],
      capabilities: ["tools", "parallelTools", "streaming"], nativeCapabilities: ["webSearch"],
      customParameters: '{"temperature":0,"extra":[true,null]}',
    }, context);
    const result = prepareMutation(context, draft, ["two", "one"]).mutation;
    if (result?.op !== "add") throw new Error("Missing import");
    expect(result.models).toHaveLength(2);
    expect(result.models[0]).toMatchObject({
      id: "one", source: "preset", tools: false, parallelTools: false, priceInput: 0, priceOutput: 2,
      capabilities: ["streaming"], inputModalities: ["text", "audio"], nativeCapabilities: ["webSearch"],
    });
    expect(result.models[0]).not.toHaveProperty("reasoningEffortFixed");
    expect(result.models[1]).toMatchObject({ id: "two", priceInput: 1, priceOutput: 1, outputModalities: [], capabilities: [] });
    expect(result.models[0].customParameters).not.toBe(result.models[1].customParameters);
    expect(context.candidates![0]).not.toHaveProperty("capabilities");
  });

  it("逐个验证合并后配置，准确指出第一个超限模型且不产生部分提交", () => {
    const context = batch(
      { id: "good", source: "fetch", contextWindow: 4096 },
      { id: "small", source: "fetch", contextWindow: 512 },
      { id: "tiny", source: "fetch", contextWindow: 128 },
    );
    const draft = form({ maxInput: "1024" }, context);
    expect(prepareMutation(context, draft, ["good", "tiny", "small"])).toEqual({
      issue: { tab: "identity", field: "maxInput", key: "tooLarge", modelId: "small" },
    });
    expect(prepareMutation(context, draft, ["good"]).mutation?.op).toBe("add");
  });
});

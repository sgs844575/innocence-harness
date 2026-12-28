import { isModelParameters, reasoningLevelIssue } from "@innocenceharness/harness-providers";
import type { ModelInfo, ProviderProfile } from "../../../../shared/ipc";
import type { EditorIssue, ModelDraft } from "./modelEditorState";
import { displayGroups } from "./modelEditorStateGroups";
import { parseRates } from "./modelRates";

export function parseParameters(text: string): {
  value?: ModelInfo["customParameters"];
  error?: "invalidJson" | "unsafe";
} {
  if (!text.trim()) return {};
  try {
    const value: unknown = JSON.parse(text, (_key, entry: unknown) => {
      if (typeof entry === "number" && !Number.isFinite(entry)) throw new Error();
      return entry;
    });
    if (!value || typeof value !== "object" || Array.isArray(value)) return { error: "invalidJson" };
    return isModelParameters(value) ? { value } : { error: "unsafe" };
  } catch {
    // 解析错误可能包含参数片段，禁止将异常原文传给页面或日志。
    return { error: "invalidJson" };
  }
}

function validName(text: string): boolean {
  const level = text.trim();
  return level.length > 0 && level.length <= 128 && !/[\u0000-\u001f\u007f]/.test(level) &&
    !["__proto__", "constructor", "prototype"].includes(level.toLowerCase());
}

export function validReasoningLevel(text: string): boolean {
  return validName(text) && text.trim().toLowerCase() !== "default";
}

const lengthKeys = ["contextWindow", "maxInput", "maxOutput"] as const;
const numberKeys = [...lengthKeys, "reasoningTokenBudget"] as const;

export function parseDraft(draft: ModelDraft): { issue: EditorIssue } | { fields: Partial<ModelInfo> } {
  const fields: Partial<ModelInfo> = {};
  for (const key of ["name", "group"] as const) {
    if (draft.touched.has(key)) fields[key] = draft[key].trim() || undefined;
  }
  for (const field of numberKeys) {
    const budget = field === "reasoningTokenBudget";
    if (budget && !draft.capabilities.includes("reasoning")) continue;
    const text = draft[field].trim();
    const value = Number(text);
    if (text && (!/^\d+$/.test(text) || !Number.isSafeInteger(value) || value <= 0)) {
      return { issue: { tab: budget ? "thinking" : "identity", field, key: "positive" } };
    }
    if (!budget && draft.mode !== "import" && draft.contextWindow.trim() && value > Number(draft.contextWindow)) {
      return { issue: { tab: "identity", field, key: "tooLarge" } };
    }
    if (draft.touched.has(field)) fields[field] = text ? value : undefined;
  }
  const { prices, invalid } = parseRates(draft);
  if (invalid) return { issue: { tab: "identity", field: invalid, key: "badRate" } };
  for (const key of ["priceInput", "priceCachedInput", "priceOutput"] as const) {
    if (draft.touched.has(key)) fields[key] = prices[key];
  }
  if (draft.touched.has("customParameters")) {
    const { error, value } = parseParameters(draft.customParameters);
    if (error) return { issue: { tab: "params", field: "customParameters", key: error } };
    fields.customParameters = value;
  }
  return { fields };
}

function validateReasoning(profile: ProviderProfile, model: ModelInfo): EditorIssue | undefined {
  const tab = "thinking";
  const budget = model.reasoningTokenBudget;
  // 固定档位的旧预设没有可供选择的缺省列表。用户显式配置后才校验选择器的档位。
  if (model.reasoningEffortFixed && model.reasoningEfforts === undefined && !model.defaultReasoningEffort &&
      !model.reasoningParamMap && budget === undefined) return;
  const levels = model.reasoningEfforts ?? ["low", "high", "max"];
  if (levels.some((level) => !validReasoningLevel(level)) ||
      new Set(levels.map((level) => level.toLowerCase())).size !== levels.length) {
    return { tab, field: "reasoningEfforts", key: "badLevel" };
  }
  if (!levels.some((level) => level !== "off" && level !== "none")) {
    return { tab, field: "reasoningEfforts", key: "noLevels" };
  }
  if (model.defaultReasoningEffort && (!validReasoningLevel(model.defaultReasoningEffort) ||
      (model.reasoningEfforts && !levels.includes(model.defaultReasoningEffort)))) {
    return { tab, field: "defaultReasoningEffort", key: "badLevel" };
  }
  const map = model.reasoningParamMap ?? {};
  for (const [level, value] of Object.entries(map)) {
    if (!validName(level) || !validName(value)) return { tab, field: "reasoningParamMap", key: "badLevel", level };
  }
  // 选择“跟随模型”且未设默认档位的请求也可能发送预算。
  if (budget !== undefined && !model.defaultReasoningEffort) {
    const key = reasoningLevelIssue(profile, model);
    if (key) return { tab, field: "reasoningTokenBudget", key };
  }
  const enabled = new Set(levels);
  if (model.defaultReasoningEffort) enabled.add(model.defaultReasoningEffort);
  if (model.selectedReasoningEffort) enabled.add(model.selectedReasoningEffort);
  // 档位可能由选择器切换，不能只验证当前默认档位。
  for (const level of enabled) {
    const key = reasoningLevelIssue(profile, model, level);
    if (key === "effortUnsupported") return { tab, field: "reasoningParamMap", level, key };
    if (key) {
      if (budget !== undefined) return { tab, field: "reasoningTokenBudget", key };
      return { tab: "identity", field: model.maxOutput !== undefined ? "maxOutput" : "contextWindow", key };
    }
  }
}

export function validateModel(profile: ProviderProfile, model: ModelInfo): EditorIssue | undefined {
  for (const field of lengthKeys) {
    const value = model[field];
    if (value === undefined) continue;
    if (!Number.isSafeInteger(value) || value < 1) return { tab: "identity", field, key: "positive" };
    if (model.contextWindow !== undefined && value > model.contextWindow) return { tab: "identity", field, key: "tooLarge" };
  }
  for (const field of ["priceInput", "priceCachedInput", "priceOutput"] as const) {
    const value = model[field];
    if (value !== undefined && (!Number.isFinite(value) || value < 0)) return { tab: "identity", field, key: "badRate" };
  }
  const { capabilities } = displayGroups(model);
  if (capabilities.includes("parallelTools") && !capabilities.includes("tools")) {
    return { tab: "capabilities", field: "capabilities", key: "invalidCapabilities" };
  }
  const budget = model.reasoningTokenBudget;
  if (budget !== undefined) {
    const field = "reasoningTokenBudget";
    if (!Number.isSafeInteger(budget) || budget < 1) return { tab: "thinking", field, key: "positive" };
    if (budget > (model.maxOutput ?? model.contextWindow ?? Infinity)) return { tab: "thinking", field, key: "badBudget" };
  }
  if (capabilities.includes("reasoning")) {
    const issue = validateReasoning(profile, model);
    if (issue) return issue;
  }
  if (model.customParameters !== undefined && !isModelParameters(model.customParameters)) {
    return { tab: "params", field: "customParameters", key: "unsafe" };
  }
}

import { isDeepStrictEqual } from "node:util";
import { reasoningLevelIssue } from "@innocenceharness/harness-providers";
import {
  mergeModelCapabilities, modelEffortFixed, normalizeModel, validateModelConfiguration, type ModelInfo, type ProviderProfile,
} from "@innocenceharness/harness-electron";
import type { HarnessSettingsPatch, ModelConfigurationChanges, ModelConfigurationMutation } from "../shared/settingsPatch";

const prices = ["priceInput", "priceCachedInput", "priceOutput"] as const;
const editable = new Set<string>([
  "name", "group", "contextWindow", "maxInput", "maxOutput", "selectedReasoningEffort", ...prices,
  "inputModalities", "outputModalities", "capabilities", "nativeCapabilities", "customParameters",
  "reasoningEfforts", "defaultReasoningEffort", "reasoningParamMap", "reasoningTokenBudget",
  "vision", "audio", "video", "pdf", "tools", "parallelTools", "reasoning", "structuredOutput",
  "webSearch", "systemMessage", "streaming",
] satisfies (keyof ModelConfigurationChanges)[]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value) &&
    (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);
}

function validId(id: unknown): id is string {
  return typeof id === "string" && id !== "" && id === id.trim();
}

function invalid(): never {
  // 错误会经过宿主桥接层，不能包含请求参数或设置快照。
  throw new Error("Invalid model configuration");
}

function checkModel(model: ModelInfo): void {
  if (!isRecord(model) || !validId(model.id) || !["manual", "fetch", "preset"].includes(model.source) ||
      (model.dirty !== undefined && typeof model.dirty !== "boolean") ||
      Object.keys(model).some((key) => !editable.has(key) && !["id", "source", "dirty"].includes(key))) invalid();
  for (const key of prices) {
    const price = model[key];
    if (price !== undefined && (!Number.isFinite(price) || price < 0)) invalid();
  }
  if (validateModelConfiguration(model)) invalid();
}

function editModel(previous: ModelInfo, changes: ModelConfigurationChanges, expected?: ModelConfigurationChanges): ModelInfo {
  if (!isRecord(changes) || !Object.keys(changes).length) invalid();
  if (expected !== undefined) {
    if (!isRecord(expected)) invalid();
    for (const [key, value] of Object.entries(expected)) {
      if (!editable.has(key) || !Object.hasOwn(changes, key) || value === undefined) invalid();
      if (!isDeepStrictEqual(previous[key as keyof ModelConfigurationChanges] ?? null, value)) {
        throw new Error("Model configuration changed");
      }
    }
  }
  const fields: Partial<ModelInfo> = Object.fromEntries(Object.entries(changes).map(([key, value]) => {
    if (!editable.has(key) || value === undefined) invalid();
    return [key, value === null ? undefined : value];
  }));
  checkModel({ ...previous, ...fields });
  // 按显式组同步旧布尔标志。旧字段单独变更时也要反映到现有组中。
  const candidate = mergeModelCapabilities(previous, fields);
  checkModel(candidate);
  if (fields.selectedReasoningEffort && candidate.reasoningEfforts &&
      !candidate.reasoningEfforts.includes(fields.selectedReasoningEffort)) invalid();
  if (Object.keys(changes).every((key) => key === "selectedReasoningEffort")) return candidate;
  return { ...candidate, dirty: true };
}

/** 在提交队列内对最新的唯一目标做单次替换。整批校验通过后才返回新列表。 */
export function applyModelConfiguration(
  profiles: ProviderProfile[],
  mutation: ModelConfigurationMutation,
  { providerProfiles, modelRates }: HarnessSettingsPatch,
): ProviderProfile[] {
  if (!isRecord(mutation) || !validId(mutation.profileId)) invalid();
  const keys = mutation.op === "add" ? ["op", "profileId", "models"] :
    mutation.op === "remove" ? ["op", "profileId", "modelId"] : ["op", "profileId", "modelId", "changes", "expected"];
  if (Object.keys(mutation).some((key) => !keys.includes(key))) invalid();
  const { profileId } = mutation;
  const matches = profiles.filter((profile) => profile.id === profileId);
  if (matches.length !== 1) throw new Error("Model profile is no longer available");
  if (providerProfiles?.updates?.some((update) => update.id === profileId &&
      (update.create || update.changes?.models !== undefined))) invalid();
  const profile = matches[0];
  let models: ModelInfo[];
  if (mutation.op === "add") {
    if (!Array.isArray(mutation.models) || !mutation.models.length) invalid();
    const seen = new Set(profile.models.map((model) => model.id));
    models = [...profile.models];
    for (const model of mutation.models) {
      checkModel(model);
      if (seen.has(model.id)) throw new Error("Duplicate model identifier");
      if (modelRates?.profileId === profileId && modelRates.modelId === model.id) invalid();
      seen.add(model.id);
      const resolved = normalizeModel(model, profile.name, profile.apiFormat);
      if (!resolved) invalid();
      // 读取旧配置可以容错，交互式导入则不能悄悄丢弃用户指定的限制或默认档位。
      for (const key of ["maxInput", "maxOutput", "reasoningTokenBudget", "defaultReasoningEffort"] as const) {
        if (model[key] !== undefined && model[key] !== resolved[key]) invalid();
      }
      checkModel(resolved);
      // 新增目标从模型默认档位开始。缺失选择的旧记录仍兼容全局偏好。
      resolved.selectedReasoningEffort ??= "";
      models.push(model.source === "manual" ? { ...resolved, dirty: true } : resolved);
    }
  } else if (mutation.op === "edit" || mutation.op === "remove") {
    if (!validId(mutation.modelId)) invalid();
    if (modelRates?.profileId === profileId && modelRates.modelId === mutation.modelId) invalid();
    const targets = profile.models.filter((model) => model.id === mutation.modelId);
    if (targets.length !== 1) throw new Error("Model is no longer available");
    if (mutation.op === "remove") {
      models = profile.models.filter((model) => model !== targets[0]);
    } else {
      const edited = editModel(targets[0], mutation.changes, mutation.expected);
      const selection = mutation.changes.selectedReasoningEffort;
      if (selection && (edited.reasoning === false || modelEffortFixed(profile, edited) ||
          reasoningLevelIssue(profile, edited, selection))) invalid();
      models = profile.models.map((model) => model === targets[0] ? edited : model);
    }
  } else {
    invalid();
  }
  return profiles.map((entry) => entry === profile ? { ...profile, models } : entry);
}

import {
  apiFormatOf, pickModelRequestOptions, reasoningLevelIssue, reasoningOptionIssue, type ModelRequestOptions, type ProviderModel,
} from "@innocenceharness/harness-providers";
import { presetEffortFixed, type ModelInfo } from "./modelPresets";
import { syncModelCapabilities } from "./modelConfiguration";
import type { ProviderProfile } from "./settings";

export interface ModelInvocationOptions extends ModelRequestOptions {
  capabilities?: ProviderModel["capabilities"];
}

export function wireReasoningEffort(
  models: readonly Pick<ModelInfo, "id" | "reasoningParamMap">[],
  activeModel: string,
  effort: string | undefined,
): string | undefined {
  if (!effort) return undefined;
  const map = models.find((model) => model.id === activeModel)?.reasoningParamMap;
  return map && Object.hasOwn(map, effort) ? map[effort] : effort;
}

/** 分开传递支持的输入、输出、执行能力和原生声明，原生声明本身不注册工具。 */
function capabilitiesOf(model: ModelInfo): NonNullable<ProviderModel["capabilities"]> {
  const result: Record<string, boolean> = {};
  const project = (prefix: string, values: readonly string[] | undefined, keys: string[]) => {
    if (!values) return;
    for (const key of keys) result[prefix + key[0]!.toUpperCase() + key.slice(1)] = values.includes(key);
  };
  project("input", model.inputModalities, ["text", "image", "video", "audio", "document"]);
  project("output", model.outputModalities, ["text", "image", "video", "audio", "vector"]);
  project("native", model.nativeCapabilities, ["webSearch", "document", "image", "audio", "video", "tools", "structuredOutput", "reasoning"]);
  for (const key of ["tools", "parallelTools", "streaming", "structuredOutput", "reasoning", "systemMessage"] as const) {
    if (model[key] !== undefined) result[key] = model[key];
  }
  // 未声明图片能力时与发送门控保持一致，不能在解析历史时再借用另一个活动模型的能力。
  result.inputImage = model.vision === true;
  if (model.pdf !== undefined) result.inputDocument = model.pdf;
  if (model.audio !== undefined) result.inputAudio = model.audio;
  if (model.video !== undefined) result.inputVideo = model.video;
  if (model.webSearch !== undefined) result.nativeWebSearch = model.webSearch;
  if (model.capabilities?.some((name) => name === "embedding" || name === "rerank")) result.outputText = false;
  return result;
}

export function modelEffortFixed(profile: Pick<ProviderProfile, "name" | "apiFormat">, model: ModelInfo): boolean {
  // 单价、名称等变动也会置 dirty。只有模型自身提供了思考配置才覆盖固定档位。
  const ownReasoning = (model.source !== "preset" || model.dirty) && (model.reasoningEfforts?.length || model.defaultReasoningEffort ||
    model.reasoningTokenBudget || model.reasoningParamMap);
  return !ownReasoning && presetEffortFixed(profile.name, model.id, profile.apiFormat);
}

export function modelRequestSettings(profile: ProviderProfile, id: string, legacyEffort?: string): ModelInvocationOptions {
  const matches = profile.models.filter((model) => model.id === id);
  if (matches.length !== 1) throw new Error("Model selection is ambiguous or unavailable");
  const model = syncModelCapabilities(matches[0]!);
  const capabilities = capabilitiesOf(model);
  const fixed = modelEffortFixed(profile, model);
  const allowed = (level?: string) => level && (!model.reasoningEfforts || model.reasoningEfforts.includes(level)) ? level : undefined;
  // 旧的全局偏好仅在当前接口和额度下有效，不能让调整上限后的模型无法调用。
  const selected = model.reasoning === false || fixed ? undefined :
    allowed(model.selectedReasoningEffort) ?? allowed(model.defaultReasoningEffort) ??
      (model.selectedReasoningEffort === undefined && !reasoningLevelIssue(profile, model, legacyEffort)
        ? allowed(legacyEffort) : undefined);
  const mapped = wireReasoningEffort([model], id, selected);
  const effort = (selected === "off" || selected === "none") && mapped !== "none" ? "off" : mapped;
  const disabled = fixed || model.reasoning === false || selected === "off" || selected === "none" ||
    effort === "off" || effort === "none";
  const options = pickModelRequestOptions({
    maxTokens: model.maxOutput,
    maxInput: model.maxInput,
    contextWindow: model.contextWindow,
    reasoningEffort: effort,
    reasoningEffortMapped: Boolean(selected && model.reasoningParamMap && Object.hasOwn(model.reasoningParamMap, selected)),
    reasoningTokenBudget: disabled ? undefined : model.reasoningTokenBudget,
    customParameters: model.customParameters,
  });
  return { ...options, capabilities };
}

/** 同一校验用于测试连接和对话入口。数值思考预算仅由支持该字段的接口接收。 */
export function unsupportedModelRequest(profile: ProviderProfile, config: ModelInvocationOptions): boolean {
  const { capabilities } = config;
  if (capabilities?.inputText === false || capabilities?.outputText === false) return true;
  return Boolean(reasoningOptionIssue(apiFormatOf(profile), config));
}

import {
  modelRequestSettings, resolveActive, unsupportedModelRequest, type HarnessSettings,
} from "@innocenceharness/harness-electron";
import type { RequestLimits } from "@innocenceharness/harness-session";

/** 与模型步使用同一服务、模型及能力归一化。无效选择和未启用服务不能借用同名模型的图像能力。 */
export function attachmentModel(settings: HarnessSettings): RequestLimits {
  const active = resolveActive(settings);
  if (active.kind === "mock") return {};
  const profiles = settings.profiles.filter((item) => item.id === settings.activeProfileId);
  if (profiles.length !== 1) return {};
  const profile = profiles[0]!;
  try {
    const model = modelRequestSettings(profile, active.model, settings.reasoningEffort);
    if (unsupportedModelRequest(profile, model)) return {};
    const images = model.capabilities?.inputImage;
    return {
      inputImage: typeof images === "boolean" ? images : undefined, maxInput: model.maxInput, contextWindow: model.contextWindow,
      maxOutput: model.maxTokens, reasoningTokenBudget: model.reasoningTokenBudget,
    };
  } catch { return {}; }
}

import { isModelParameters } from "./model-parameters";
import { apiFormatOf, type ApiFormat } from "./apiFormat";

/** 保存、选择和调用共用档位校验。这里的 level 是模型声明的名称，映射后再校验协议值。 */
export function reasoningLevelIssue(
  profile: Parameters<typeof apiFormatOf>[0],
  model: {
    reasoningParamMap?: Record<string, string>;
    reasoningTokenBudget?: number;
    maxOutput?: number;
    contextWindow?: number;
  },
  level?: string,
) {
  const map = model.reasoningParamMap;
  const mapped = !!(level && map && Object.hasOwn(map, level));
  const effort = level === "off" || level === "none" ? "off" : mapped ? map![level!] : level;
  return reasoningOptionIssue(apiFormatOf(profile), {
    reasoningEffort: effort, reasoningEffortMapped: mapped,
    reasoningTokenBudget: model.reasoningTokenBudget, contextWindow: model.contextWindow, maxTokens: model.maxOutput,
  });
}
import type { ModelRequestOptions } from "./types";

/** 档位取已映射的接口值。显式预算优先于档位，关闭时两个值都不启用。 */
export function reasoningOptionIssue(
  format: ApiFormat,
  options: ModelRequestOptions,
): "budgetUnsupported" | "budgetRange" | "effortUnsupported" | undefined {
  const { reasoningEffort: effort, reasoningTokenBudget: budget, maxTokens, contextWindow } = options;
  if (effort === "off" || effort === "none") return undefined;
  if (budget !== undefined) {
    if (format !== "messages" && format !== "native-generative") return "budgetUnsupported";
    if (!Number.isSafeInteger(budget) || budget < (format === "messages" ? 1024 : 1) ||
        (maxTokens !== undefined && budget >= maxTokens) ||
        (contextWindow !== undefined && budget >= contextWindow)) return "budgetRange";
    return undefined;
  }
  if (!effort) return undefined;
  if (format === "messages" && effort !== "auto") {
    if (!["low", "medium", "high", "xhigh", "max"].includes(effort) &&
        (effort !== "minimal" || options.reasoningEffortMapped)) return "effortUnsupported";
    // 旧档位换算为至少 1024 的预算，需给回复预留空间。
    if (!options.reasoningEffortMapped &&
        ((maxTokens !== undefined && maxTokens <= 1024) ||
         (contextWindow !== undefined && contextWindow <= 1024))) return "budgetRange";
  }
  if (format === "native-generative" && !["minimal", "low", "medium", "high", "auto"].includes(effort) &&
      (options.reasoningEffortMapped || (effort !== "max" && effort !== "xhigh"))) return "effortUnsupported";
  return undefined;
}

/** 只投影模型本轮需要的参数。密钥、地址和传输函数留在提供方配置中。 */
export function pickModelRequestOptions(config: ModelRequestOptions): ModelRequestOptions | undefined {
  const options: ModelRequestOptions = {};
  for (const key of ["maxTokens", "maxInput", "contextWindow", "reasoningTokenBudget", "minimumReasoningTokens"] as const) {
    const value = config[key];
    if (value === undefined) continue;
    if (!Number.isSafeInteger(value) || value <= 0) throw new Error("Invalid token limit");
    options[key] = value;
  }
  if (config.temperature !== undefined) options.temperature = config.temperature;
  if (config.reasoningEffort) {
    options.reasoningEffort = config.reasoningEffort;
    if (config.reasoningEffortMapped === true) options.reasoningEffortMapped = true;
  }
  if (config.customParameters !== undefined) {
    if (!isModelParameters(config.customParameters)) throw new Error("Invalid custom model parameters");
    options.customParameters = structuredClone(config.customParameters);
  }
  return Object.keys(options).length ? options : undefined;
}

import type { Provider, ProviderModel } from "@innocenceharness/harness-providers";
import {
  estimateInputTokens, inputLimit, positiveLimit, type ContextManager, type Message, type RequestLimits,
} from "@innocenceharness/harness-session";

export interface RequestPolicy {
  model?: ProviderModel;
  tools: boolean;
  parallel: boolean;
  limits?: RequestLimits;
}

/** 一次运行共享相同的提供方与配置。子代理走相同的入口，不回查宿主当前选择。 */
export function requestPolicy(provider: Provider, compactor?: ContextManager): RequestPolicy {
  const candidate = (provider as Provider & { model?: ProviderModel }).model;
  const model = typeof candidate?.providerId === "string" && typeof candidate.modelId === "string"
    ? { ...candidate, ...(candidate.requestOptions && { requestOptions: { ...candidate.requestOptions } }) }
    : undefined;
  const options = model?.requestOptions;
  const maxInput = positiveLimit(options?.maxInput ?? compactor?.options.maxInput);
  // 旧载体只有压缩提示，不能将其误当成该次模型的硬上限。
  const contextWindow = positiveLimit(options?.contextWindow ?? (maxInput && compactor?.options.contextWindow));
  const maxOutput = positiveLimit(options?.maxTokens ?? compactor?.options.maxOutput);
  const thinking = model?.capabilities?.reasoning !== false && options?.reasoningEffort !== "off" && options?.reasoningEffort !== "none";
  const reasoningTokenBudget = thinking ? positiveLimit(options?.minimumReasoningTokens ?? options?.reasoningTokenBudget) : undefined;
  const inputImage = model?.capabilities?.inputImage !== false && provider.capabilities?.inputImage !== false;
  return {
    model,
    tools: model?.capabilities?.tools !== false && provider.capabilities?.tools !== false,
    parallel: model?.capabilities?.parallelTools !== false && provider.capabilities?.parallelTools !== false,
    ...(maxInput || contextWindow ? { limits: { maxInput, contextWindow, maxOutput, reasoningTokenBudget, inputImage } } : {}),
  };
}

/** 校验压缩后的输入。剩余窗口只约束本步输出，不把历史或预算从窗口重复扣除。 */
export function modelForStep(policy: RequestPolicy, messages: Message[], overhead: number): ProviderModel | undefined {
  const { model, limits } = policy;
  if (!limits) return model;
  const input = overhead + estimateInputTokens(messages, limits.inputImage);
  if (limits.maxInput !== undefined && input > limits.maxInput) throw new Error("Model input limit exceeded");
  if (input > inputLimit(limits)) throw new Error("Model context window exhausted");
  if (!model || !limits.contextWindow) return model;
  const remaining = limits.contextWindow - input;
  const maxTokens = Math.min(remaining, limits.maxOutput ?? remaining);
  return { ...model, requestOptions: { ...model.requestOptions, maxTokens } };
}

import type { Provider, ProviderModel, ProviderStep } from "@innocenceharness/harness-providers";
import {
  estimateInputTokens, inputLimit, positiveLimit, type ContextManager, type Message, type RequestLimits,
} from "@innocenceharness/harness-session";

export interface RequestPolicy {
  model?: ProviderModel;
  tools: boolean;
  parallel: boolean;
  limits?: RequestLimits;
}

function tighter(a?: number, b?: number): number | undefined {
  const first = positiveLimit(a);
  const second = positiveLimit(b);
  return first === undefined ? second : second === undefined ? first : Math.min(first, second);
}

/** 当前模型步的摘要和主请求共用同一份声明。动态步骤不继承会话创建时的模型上限。 */
export function requestPolicy(provider: Provider, compactor?: ContextManager, step?: ProviderStep): RequestPolicy {
  const candidate = (provider as Provider & { model?: ProviderModel }).model;
  const model = typeof candidate?.providerId === "string" && typeof candidate.modelId === "string" ? candidate : undefined;
  const options = model?.requestOptions;
  const maxInput = step ? tighter(options?.maxInput, step.limits?.maxInput)
    : positiveLimit(options?.maxInput ?? compactor?.options.maxInput);
  // 旧载体只有压缩提示，不能将其误当成该次模型的硬上限。
  const contextWindow = step ? tighter(options?.contextWindow, step.limits?.contextWindow)
    : positiveLimit(options?.contextWindow ?? (maxInput && compactor?.options.contextWindow));
  const maxOutput = step ? tighter(options?.maxTokens, step.limits?.maxOutput)
    : positiveLimit(options?.maxTokens ?? compactor?.options.maxOutput);
  const thinking = model?.capabilities?.reasoning !== false && options?.reasoningEffort !== "off" && options?.reasoningEffort !== "none";
  const reasoningTokenBudget = thinking ? positiveLimit(options?.minimumReasoningTokens ?? options?.reasoningTokenBudget) : undefined;
  const tools = model?.capabilities?.tools !== false && provider.capabilities?.tools !== false;
  const parallel = model?.capabilities?.parallelTools !== false && provider.capabilities?.parallelTools !== false;
  const image = model?.capabilities?.inputImage;
  const providerImage = provider.capabilities?.inputImage;
  const inputImage = image !== false && providerImage !== false && step?.inputImage !== false &&
    (!step || image === true || providerImage === true || step.inputImage === true);
  const requestOptions = step ? {
    ...structuredClone(options),
    ...(maxInput && { maxInput }),
    ...(contextWindow && { contextWindow }),
    ...(maxOutput && { maxTokens: maxOutput }),
  } : options && { ...options };
  return {
    model: model && {
      ...model,
      ...(requestOptions && { requestOptions }),
      ...(step && { capabilities: {
        ...model.capabilities, inputImage, ...(!tools && { tools }), ...(!parallel && { parallelTools: false }),
      } }),
    },
    tools,
    parallel,
    // 即使当前模型未给出窗口，也要显式传递本步配置，阻止压缩器回查旧窗口。
    ...(step || maxInput || contextWindow ? { limits: { maxInput, contextWindow, maxOutput, reasoningTokenBudget, inputImage } } : {}),
  };
}

/** 校验压缩后的输入。剩余窗口只约束本步输出，不把历史或预算从窗口重复扣除。 */
export function modelForStep(policy: RequestPolicy, messages: Message[], overhead: number): ProviderModel | undefined {
  const { model, limits } = policy;
  if (!limits || (!limits.maxInput && !limits.contextWindow)) return model;
  const input = overhead + estimateInputTokens(messages, limits.inputImage);
  if (limits.maxInput !== undefined && input > limits.maxInput) throw new Error("Model input limit exceeded");
  if (input > inputLimit(limits)) throw new Error("Model context window exhausted");
  if (!model || !limits.contextWindow) return model;
  const remaining = limits.contextWindow - input;
  const maxTokens = Math.min(remaining, limits.maxOutput ?? remaining);
  return { ...model, requestOptions: { ...model.requestOptions, maxTokens } };
}

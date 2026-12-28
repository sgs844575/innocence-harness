import type { SharedV3ProviderOptions } from "@ai-sdk/provider";
import { reasoningOptionIssue, type ModelRequestOptions, type ProviderModel } from "@innocenceharness/harness-providers";
import type { ProviderProtocol } from "./model-factory";

/** 老载体可借助接口库自带的标识。新载体由工厂声明格式，跨加载器保持一致。 */
export function modelProtocolOf(model: ProviderModel): ProviderProtocol | undefined {
  switch (model.apiFormat) {
    case "messages": return "anthropic";
    case "native-generative": return "google";
    case "responses": return "responses";
    case "chat-completions": return "openai";
    default: return protocolFor(model.value);
  }
}

export function toSdkRequestOptions(model: ProviderModel): {
  temperature?: number;
  maxOutputTokens?: number;
  providerOptions?: SharedV3ProviderOptions;
} {
  if (!model.requestOptions && model.capabilities?.tools !== false) return {};
  let options = model.capabilities?.reasoning === false
    ? { ...model.requestOptions, reasoningEffort: undefined, reasoningTokenBudget: undefined }
    : model.requestOptions ?? {};

  const protocol = modelProtocolOf(model);
  let maxOutputTokens = options.maxTokens;
  if (protocol === "anthropic" || protocol === "google") {
    const minimum = options.minimumReasoningTokens;
    const budget = thinkingBudget(options);
    if (protocol === "anthropic" && minimum !== undefined && budget !== undefined && maxOutputTokens !== undefined) {
      // 仅档位换算的预算可以随剩余窗口收紧；不修改后续请求的模型设置。
      options = { ...options, reasoningTokenBudget: Math.min(budget, Math.max(minimum, maxOutputTokens - minimum)) };
    }
    const issue = reasoningOptionIssue(protocol === "anthropic" ? "messages" : "native-generative", options);
    if (issue === "effortUnsupported") throw new Error("Unsupported reasoning effort for the selected protocol");
    if (issue) throw new Error("Invalid reasoning budget for the output limit");
    // 消息协议会在序列化时把思考预算加回上限，原生协议则以总量为准。
    if (protocol === "anthropic" && maxOutputTokens !== undefined) maxOutputTokens -= thinkingBudget(options) ?? 0;
  }
  // providerOptions 键必须等于工厂创建模型时用的 name（即 providerId），
  // 自定义命名的档案用字面协议名作键会被 SDK 静默丢弃。
  let providerOptions = protocol ? toProviderOptions(protocol, options, model.providerId) : undefined;
  if (protocol === "anthropic" && model.capabilities?.tools === false) {
    // 不允许接口为未知模型自动合成提取结构化结果的函数。
    providerOptions = { anthropic: { ...providerOptions?.anthropic, structuredOutputMode: "outputFormat" } };
  }
  return {
    ...(options.temperature !== undefined ? { temperature: options.temperature } : {}),
    ...(maxOutputTokens !== undefined ? { maxOutputTokens } : {}),
    ...(providerOptions ? { providerOptions } : {}),
  };
}

function protocolFor(value: unknown): ProviderProtocol | undefined {
  if (!value || typeof value !== "object") return undefined;
  const provider = (value as { provider?: unknown }).provider;
  if (typeof provider !== "string") return undefined;
  if (provider.startsWith("openai")) return "openai";
  if (provider.startsWith("anthropic")) return "anthropic";
  if (provider.startsWith("google")) return "google";
  return undefined;
}

function toProviderOptions(
  protocol: ProviderProtocol,
  options: ModelRequestOptions,
  providerId: string,
): SharedV3ProviderOptions | undefined {
  switch (protocol) {
    case "responses":
      return optionsForCompatibleProtocol(options, "openai");
    case "openai":
    case "openai-compatible":
      return optionsForCompatibleProtocol(options, providerId);
    case "anthropic":
      return optionsForMessagesProtocol(options);
    case "google":
      return optionsForNativeProtocol(options);
    default:
      return undefined;
  }
}

export function compatibleEffort(options: ModelRequestOptions): string | undefined {
  if (!options.reasoningEffort || options.reasoningEffort === "off") return undefined;
  return options.reasoningEffort === "max" && !options.reasoningEffortMapped ? "xhigh" : options.reasoningEffort;
}

function optionsForCompatibleProtocol(options: ModelRequestOptions, providerId: string): SharedV3ProviderOptions | undefined {
  const reasoningEffort = compatibleEffort(options);
  return reasoningEffort
    ? { [providerId]: { reasoningEffort } }
    : undefined;
}

function thinkingBudget(options: ModelRequestOptions): number | undefined {
  return options.reasoningEffort === "off" || options.reasoningEffort === "none" ? undefined : options.reasoningTokenBudget;
}

function optionsForMessagesProtocol(options: ModelRequestOptions): SharedV3ProviderOptions | undefined {
  const effort = options.reasoningEffort;
  if (effort === "off" || effort === "none") return undefined;
  if (options.reasoningTokenBudget !== undefined) {
    return {
      anthropic: {
        thinking: { type: "enabled", budgetTokens: options.reasoningTokenBudget },
      },
    };
  }
  if (effort === "auto") return { anthropic: { thinking: { type: "adaptive" } } };
  return effort ? { anthropic: { effort } } : undefined;
}

function optionsForNativeProtocol(options: ModelRequestOptions): SharedV3ProviderOptions | undefined {
  const effort = options.reasoningEffort;
  if (effort === "off" || effort === "none") return undefined;
  if (options.reasoningTokenBudget !== undefined) {
    return { google: { thinkingConfig: { thinkingBudget: options.reasoningTokenBudget } } };
  }
  const level = !options.reasoningEffortMapped && (effort === "max" || effort === "xhigh") ? "high" : effort;
  return level && level !== "auto" ? { google: { thinkingConfig: { thinkingLevel: level } } } : undefined;
}

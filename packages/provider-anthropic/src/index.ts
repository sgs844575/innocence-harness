import { pickModelRequestOptions, type ModelRequestOptions, type ProviderModel } from "@innocenceharness/harness-providers";
import { createModelFactory, type ModelFactory } from "@innocenceharness/harness-ai-runtime";

export interface AnthropicProviderConfig extends ModelRequestOptions {
  apiKey?: string;
  apiFormat?: import("@innocenceharness/harness-providers").ApiFormat;
  baseURL?: string;
  model: string;
  capabilities?: ProviderModel["capabilities"];
  id?: string;
  /** Injectable only for model-factory tests. */
  fetchImpl?: typeof fetch;
}

export type AnthropicModelFactory = Pick<ModelFactory, "create">;

/**
 * Creates an opaque messages-protocol model through the shared runtime factory.
 * The runtime owns all provider SDK interaction, wire transport and mapping.
 */
export function createAnthropicProvider(
  config: AnthropicProviderConfig,
  factory: AnthropicModelFactory = createModelFactory(),
): ProviderModel {
  const apiKey = config.apiKey ?? process.env.ANTHROPIC_API_KEY;
  if (!apiKey) {
    throw new Error("缺少 Anthropic API key（config.apiKey 或环境变量 ANTHROPIC_API_KEY）");
  }

  const requestOptions = pickModelRequestOptions(config);
  if (requestOptions) delete requestOptions.minimumReasoningTokens;
  const effort = requestOptions?.reasoningEffort;
  if (requestOptions && effort && !requestOptions.reasoningEffortMapped && requestOptions.reasoningTokenBudget === undefined &&
    config.capabilities?.reasoning !== false && Object.hasOwn(budgets, effort)) {
    const limit = requestOptions.maxTokens ?? requestOptions.contextWindow;
    const requested = budgets[effort]!;
    requestOptions.reasoningTokenBudget = limit === undefined ? requested : Math.min(requested, Math.max(1024, limit - 1024));
    if (requestOptions.contextWindow !== undefined) requestOptions.minimumReasoningTokens = 1024;
  }
  return factory.create({
    providerId: config.id ?? "anthropic",
    protocol: "anthropic",
    modelId: config.model,
    credential: apiKey,
    ...(config.baseURL ? { baseURL: config.apiFormat === "messages" ? `${config.baseURL.replace(/\/+$/, "").replace(/\/v1$/, "")}/v1` : config.baseURL } : {}),
    ...(config.fetchImpl ? { fetchImpl: config.fetchImpl } : {}),
    ...(config.capabilities ? { capabilities: config.capabilities } : {}),
    ...(requestOptions ? { requestOptions } : {}),
  });
}

/** 旧档位换算预算时保留答复空间，显式预算由运行时验证，不能静默修改。 */
const budgets: Record<string, number> = { minimal: 1024, low: 4096, medium: 16384, high: 32768, xhigh: 65536, max: 65536 };

/** Dynamic staging entry: a host resolves this factory from approved plugin roots. */
export default createAnthropicProvider;

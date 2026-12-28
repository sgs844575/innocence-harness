import {
  pickModelRequestOptions, reasoningOptionIssue, type ModelRequestOptions, type ProviderModel,
} from "@innocenceharness/harness-providers";
import { createModelFactory, type ModelFactory } from "@innocenceharness/harness-ai-runtime";

export interface OpenAIProviderConfig extends ModelRequestOptions {
  apiKey?: string;
  apiFormat?: import("@innocenceharness/harness-providers").ApiFormat;
  /** Override for OpenAI-compatible endpoints (Ollama, vLLM, gateways...). */
  baseURL?: string;
  model: string;
  capabilities?: ProviderModel["capabilities"];
  /** Provider id for the registry; default "openai". */
  id?: string;
  /** Injectable only for model-factory tests. */
  fetchImpl?: typeof fetch;
}

export type OpenAIModelFactory = Pick<ModelFactory, "create">;

/**
 * Creates an opaque compatible model through the shared runtime factory.
 * A configured base URL keeps the profile on the compatible protocol,
 * including legacy compatibility profiles. Wire transport, SSE parsing and
 * payload mapping are owned by the shared model runtime.
 */
export function createOpenAIProvider(
  config: OpenAIProviderConfig,
  factory: OpenAIModelFactory = createModelFactory(),
): ProviderModel {
  const apiKey = config.apiKey ?? process.env.OPENAI_API_KEY;
  if (!apiKey) {
    throw new Error("缺少 OpenAI API key（config.apiKey 或环境变量 OPENAI_API_KEY）");
  }

  const requestOptions = pickModelRequestOptions(config);
  const format = config.apiFormat === "responses" ? "responses" : "chat-completions";
  if (requestOptions && config.capabilities?.reasoning !== false && reasoningOptionIssue(format, requestOptions)) {
    throw new Error("The selected protocol does not support a reasoning token budget");
  }
  return factory.create({
    providerId: config.id ?? "openai",
    protocol: config.apiFormat === "responses" ? "responses" : config.baseURL ? "openai-compatible" : "openai",
    modelId: config.model,
    credential: apiKey,
    ...(config.baseURL ? { baseURL: config.baseURL } : {}),
    ...(config.fetchImpl ? { fetchImpl: config.fetchImpl } : {}),
    ...(config.capabilities ? { capabilities: config.capabilities } : {}),
    ...(requestOptions ? { requestOptions } : {}),
  });
}

/** Dynamic staging entry: a host resolves this factory from approved plugin roots. */
export default createOpenAIProvider;

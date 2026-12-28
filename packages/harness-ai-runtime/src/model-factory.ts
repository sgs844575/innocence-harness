import { createAnthropic } from "@ai-sdk/anthropic";
import { createGoogleGenerativeAI } from "@ai-sdk/google";
import { createOpenAI } from "@ai-sdk/openai";
import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import { pickModelRequestOptions, type ModelRequestOptions, type ProviderModel } from "@innocenceharness/harness-providers";
import { modelRequestFetch } from "./model-parameters-transport";
import { resolveModelFetch } from "./proxy-fetch";

export type ProviderProtocol = "responses" | "openai" | "openai-compatible" | "anthropic" | "google";

export interface ProviderProfile {
  providerId: string;
  protocol: ProviderProtocol | (string & {});
  modelId: string;
  credential?: string;
  baseURL?: string;
  /** Injectable only for SDK-bound model factory tests. */
  fetchImpl?: typeof fetch;
  requestOptions?: ModelRequestOptions;
  capabilities?: Readonly<Record<string, boolean | "unknown">>;
}

export interface ModelFactoryDependencies {
  createOpenAI?: (settings: {
    apiKey: string;
    baseURL?: string;
    name?: string;
    fetch?: typeof fetch;
  }) => { chat(modelId: string): unknown; responses?(modelId: string): unknown };
  createOpenAICompatible?: (settings: {
    apiKey: string;
    baseURL?: string;
    name?: string;
    fetch?: typeof fetch;
  }) => { chatModel(modelId: string): unknown };
  createAnthropic?: (settings: {
    apiKey: string;
    baseURL?: string;
    name?: string;
    fetch?: typeof fetch;
  }) => { chat(modelId: string): unknown };
  createGoogleGenerativeAI?: (settings: {
    apiKey: string;
    baseURL?: string;
    name?: string;
    fetch?: typeof fetch;
  }) => { chat(modelId: string): unknown };
}

export interface ModelFactory {
  create(profile: ProviderProfile): ProviderModel;
}

function toSupportedProtocol(protocol: ProviderProfile["protocol"]): ProviderProtocol {
  switch (protocol) {
    case "responses": return "responses";
    case "openai":
      return "openai";
    case "openai-compatible":
      return "openai-compatible";
    case "anthropic":
      return "anthropic";
    case "google":
      return "google";
    default:
      throw new Error(`Unsupported provider protocol: ${protocol}`);
  }
}

/**
 * Creates opaque model carriers for the supported provider protocols. The
 * concrete model stays within this runtime package and is never exposed by the
 * provider-neutral package boundary.
 */
export function createModelFactory(dependencies: ModelFactoryDependencies = {}): ModelFactory {
  const openAI = dependencies.createOpenAI ?? createOpenAI;
  // 兼容端点走 openai-compatible 通道：它把 reasoning_content 增量映射为
  // reasoning 流事件（官方 chat 通道会丢弃思考增量，界面无法展示思考过程）。
  const openAICompatible =
    dependencies.createOpenAICompatible ??
    (createOpenAICompatible as unknown as NonNullable<ModelFactoryDependencies["createOpenAICompatible"]>);
  const anthropic = dependencies.createAnthropic ?? createAnthropic;
  const google = dependencies.createGoogleGenerativeAI ?? createGoogleGenerativeAI;

  return {
    create(profile) {
      const credential = profile.credential?.trim();
      if (!credential) throw new Error("Provider credential is required");

      const protocol = toSupportedProtocol(profile.protocol);
      const requestOptions = profile.requestOptions && pickModelRequestOptions(profile.requestOptions);
      const capabilities = profile.capabilities && { ...profile.capabilities };
      const transport = resolveModelFetch({ fetchImpl: profile.fetchImpl });
      const requestFetch = modelRequestFetch(transport.fetch, protocol, requestOptions, capabilities);
      const options = {
        apiKey: credential,
        ...(profile.baseURL ? { baseURL: profile.baseURL } : {}),
        ...(requestFetch ? { fetch: requestFetch } : {}),
        name: profile.providerId,
      };
      let value: unknown;
      switch (protocol) {
        case "responses": {
          const client = openAI(options);
          if (!client.responses) throw new Error("Responses API is unavailable");
          value = client.responses(profile.modelId);
          break;
        }
        case "openai":
          value = openAI(options).chat(profile.modelId);
          break;
        case "openai-compatible":
          // baseURL 由 provider 插件保证存在（无 baseURL 的档案落在 openai 协议）。
          value = openAICompatible({ ...options, baseURL: profile.baseURL ?? "" }).chatModel(profile.modelId);
          break;
        case "anthropic":
          value = anthropic(options).chat(profile.modelId);
          break;
        case "google":
          value = google(options).chat(profile.modelId);
          break;
      }

      return {
        value,
        providerId: profile.providerId,
        modelId: profile.modelId,
        apiFormat: protocol === "anthropic" ? "messages" : protocol === "google" ? "native-generative" :
          protocol === "responses" ? "responses" : "chat-completions",
        ...(requestOptions ? { requestOptions } : {}),
        ...(capabilities ? { capabilities } : {}),
      };
    },
  };
}

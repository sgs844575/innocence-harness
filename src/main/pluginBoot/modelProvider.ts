import {
  modelRequestSettings, resolveActive, selectMockGreeting, unsupportedModelRequest,
  type HarnessSettings, type ModelInvocationOptions, type ProviderProfile,
} from "@innocenceharness/harness-electron";
import type { ApiFormat, Provider, ProviderModel } from "@innocenceharness/harness-providers";
import { createMockProvider } from "@innocenceharness/provider-mock";
import type { PluginBoot } from "./compose";

/** Provider instance created from a staged opaque model. */
type ModelBackedProvider = Provider & { readonly model: ProviderModel };

type ModelFactoryConfig = ModelInvocationOptions & {
  apiFormat?: ApiFormat;
  id?: string;
  apiKey?: string;
  baseURL?: string;
  model: string;
};

type StagedModelFactory = (config: ModelFactoryConfig) => ProviderModel;

export type NativeProviderProfile = {
  apiFormat?: ApiFormat;
  id: string;
  kind: ProviderProfile["kind"];
  apiKey: string;
  baseURL: string;
  model: string;
};

function asStagedModelFactory(value: unknown, id: string): StagedModelFactory {
  if (typeof value !== "function") {
    throw new Error(`provider factory "${id}" did not export a callable model factory`);
  }
  return value as StagedModelFactory;
}

function modelBackedProvider(model: ProviderModel): ModelBackedProvider {
  return {
    id: model.providerId,
    model,
    async *chat() {
      // The later runtime-loop task is the only owner of model execution.
      throw new Error("Model execution is unavailable");
    },
  };
}

/** Resolves one staged native profile to a fail-closed model carrier provider. */
export async function resolveStagedProvider(
  boot: Pick<PluginBoot, "importPlugin">,
  profile: NativeProviderProfile,
  selection?: ModelInvocationOptions | string,
): Promise<ModelBackedProvider> {
  const factoryId: Record<NativeProviderProfile["kind"], string> = {
    openai: "provider-openai",
    anthropic: "provider-anthropic",
    google: "provider-google",
  };
  const id = factoryId[profile.kind];
  const factory = asStagedModelFactory(await boot.importPlugin(id), id);
  return modelBackedProvider(factory({
    id: profile.id,
    apiKey: profile.apiKey || undefined,
    baseURL: profile.baseURL || undefined,
    model: profile.model,
    ...(profile.apiFormat ? { apiFormat: profile.apiFormat } : {}),
    reasoningEffort: undefined,
    ...(typeof selection === "string" ? { reasoningEffort: selection } : selection),
  }));
}

/** 在加载提供方前固定本轮模型配置，测试连接也通过同一入口。 */
export async function buildProviderFromSettings(
  boot: Pick<PluginBoot, "importPlugin">,
  settings: HarnessSettings,
  options?: { systemLocale?: string },
): Promise<ModelBackedProvider | Provider> {
  const active = resolveActive(settings);
  const mockProvider = () =>
    createMockProvider({
      id: "mock",
      turns: [],
      exhaustedText: selectMockGreeting(settings.locale ?? "", options?.systemLocale),
    });
  if (active.kind === "mock") {
    return mockProvider();
  }
  const profiles = settings.profiles.filter((candidate) => candidate.id === settings.activeProfileId);
  if (profiles.length !== 1) throw new Error("Provider selection is ambiguous or unavailable");
  const profile = profiles[0];
  const selection = modelRequestSettings(profile, active.model, settings.reasoningEffort);
  if (unsupportedModelRequest(profile, selection)) {
    throw new Error("The selected model does not support text chat or the configured reasoning options.");
  }
  return resolveStagedProvider(boot, {
    id: profile.id,
    kind: active.kind,
    ...(profile.apiFormat ? { apiFormat: profile.apiFormat } : {}),
    apiKey: active.apiKey,
    baseURL: active.baseURL,
    model: active.model,
  }, selection);
}

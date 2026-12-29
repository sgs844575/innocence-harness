import {
  modelRequestSettings, resolveActive, selectMockGreeting, unsupportedModelRequest,
  type HarnessSettings, type ModelInvocationOptions, type ProviderProfile,
} from "@innocenceharness/harness-electron";
import type { ApiFormat, ModelCallGate, Provider, ProviderModel, ProviderStep } from "@innocenceharness/harness-providers";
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
  signal?: AbortSignal,
): Promise<ModelBackedProvider> {
  const factoryId: Record<NativeProviderProfile["kind"], string> = {
    openai: "provider-openai",
    anthropic: "provider-anthropic",
    google: "provider-google",
  };
  const id = factoryId[profile.kind];
  const factory = asStagedModelFactory(await boot.importPlugin(id), id);
  signal?.throwIfAborted();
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
  options?: { systemLocale?: string; signal?: AbortSignal; callGate?: ModelCallGate },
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
  const providerId = profile.id;
  const selection = modelRequestSettings(profile, active.model, settings.reasoningEffort);
  if (unsupportedModelRequest(profile, selection)) {
    throw new Error("The selected model does not support text chat or the configured reasoning options.");
  }
  const provider = await resolveStagedProvider(boot, {
    id: providerId,
    kind: active.kind,
    ...(profile.apiFormat ? { apiFormat: profile.apiFormat } : {}),
    apiKey: active.apiKey,
    baseURL: active.baseURL,
    model: active.model,
  }, selection, options?.signal);
  if (!options?.callGate) return provider;
  const model = { ...provider.model, callGate: options.callGate };
  if (model.providerId !== providerId || model.modelId !== active.model) throw new Error("Model identity mismatch");
  return { ...provider, model };
}

/** 路由只持有解析入口。按步固定已提交的选择，不在注册表缓存具体模型或凭据。 */
export function createLiveModelProvider(
  boot: Pick<PluginBoot, "importPlugin">,
  current: () => HarnessSettings,
  systemLocale?: () => string,
  gate?: (settings: HarnessSettings) => ModelCallGate,
): Provider & Required<Pick<Provider, "resolveStep">> {
  async function resolveStep(signal?: AbortSignal): Promise<ProviderStep> {
    signal?.throwIfAborted();
    try {
      const snapshot = current();
      const { activeProfileId, activeModel } = snapshot;
      const selected = snapshot.profiles.find((profile) => profile.id === activeProfileId)
        ?.models.find((entry) => entry.id === activeModel);
      const limits = {
        contextWindow: selected?.contextWindow, maxInput: selected?.maxInput, maxOutput: selected?.maxOutput,
      };
      // 解析器在首次异步加载前已复制请求选项，包括嵌套参数。工厂落地后不再读取设置。
      const provider = await buildProviderFromSettings(boot, snapshot, {
        systemLocale: systemLocale?.(), signal, callGate: gate?.(snapshot),
      });
      signal?.throwIfAborted();
      if (!("model" in provider)) return { provider, inputImage: false };
      if (!selected || provider.model.providerId !== activeProfileId || provider.model.modelId !== activeModel) {
        throw new Error("Model identity mismatch");
      }
      return { provider, limits, inputImage: provider.model.capabilities?.inputImage === true };
    } catch {
      signal?.throwIfAborted();
      // 工厂异常可能包含地址、认证参数或用户自定义字段。
      throw new Error("Model configuration unavailable");
    }
  }
  return {
    id: "session-model",
    resolveStep,
    async *chat(request) {
      const step = await resolveStep(request.signal);
      try { yield* step.provider.chat(request); }
      finally { await step.release?.(); }
    },
  };
}

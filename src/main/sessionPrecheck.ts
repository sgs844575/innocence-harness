import { createPermissionClassifier, DEFAULT_SETTINGS, type HarnessSettings, type PermissionClassifierOptions } from "@innocenceharness/harness-electron";
import type { buildProviderFromSettings } from "./pluginBoot/sessionComposition";

/** 一份预检缓存只服务于当前模型，不保留其他服务的凭据及工具配置。 */
function precheckSnapshot(settings: HarnessSettings): HarnessSettings {
  const { activeProfileId, activeModel, reasoningEffort, locale } = settings;
  const profiles = settings.profiles.filter((profile) => profile.id === activeProfileId).map((profile) => ({
    ...profile, models: profile.models.filter((model) => model.id === activeModel),
  }));
  return {
    ...DEFAULT_SETTINGS, activeProfileId, activeModel, reasoningEffort, locale,
    permissionClassifier: true, profiles: structuredClone(profiles),
  };
}

/** 开关和模型由宿主在配置提交后同步，只有走到询问边界才解析提供方。 */
export function sessionPrecheck(
  snapshot: HarnessSettings,
  resolve: (settings: HarnessSettings) => ReturnType<typeof buildProviderFromSettings>,
  options: Pick<PermissionClassifierOptions, "log" | "verdictService"> = {},
) {
  if (snapshot.permissionClassifier !== true) return undefined;
  const current = precheckSnapshot(snapshot);
  return createPermissionClassifier({
    ...options,
    model: async () => {
      const provider = await resolve(current);
      if (!("model" in provider)) throw new Error("Configured provider has no model");
      return provider.model;
    },
  });
}

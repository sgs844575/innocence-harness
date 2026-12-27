import { createPermissionClassifier, type HarnessSettings, type PermissionClassifierOptions } from "@innocenceharness/harness-electron";
import type { buildProviderFromSettings } from "./pluginBoot/sessionComposition";

/** 开关和模型取同一轮的快照，只有走到询问边界才解析提供方。 */
export function sessionPrecheck(
  snapshot: HarnessSettings,
  resolve: (settings: HarnessSettings) => ReturnType<typeof buildProviderFromSettings>,
  options: Pick<PermissionClassifierOptions, "log" | "verdictService"> = {},
) {
  if (snapshot.permissionClassifier !== true) return undefined;
  return createPermissionClassifier({
    ...options,
    model: async () => {
      const provider = await resolve(snapshot);
      if (!("model" in provider)) throw new Error("Configured provider has no model");
      return provider.model;
    },
  });
}

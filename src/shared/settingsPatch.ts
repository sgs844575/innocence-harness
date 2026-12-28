import type { HarnessSettings, ModelInfo, ModelPrices, ProviderProfile } from "./ipc";

/** Rebasable profile-level mutations. `create` is used only for a new id. */
export interface ProviderProfileMutation {
  id: string;
  changes?: Partial<ProviderProfile>;
  create?: ProviderProfile;
}

export interface ProviderProfilesMutation {
  updates?: ProviderProfileMutation[];
  removeIds?: string[];
  /** Explicit UI ordering for profiles that still exist after updates/removals. */
  order?: string[];
}

/** 仅传用户修改的字段。外层 null 表示清空，参数对象内部的 null 保留原义。 */
export type ModelConfigurationChanges = {
  [Key in Exclude<keyof ModelInfo, "id" | "source" | "dirty" | "reasoningEffortFixed">]?: ModelInfo[Key] | null;
};

export type ModelConfigurationMutation =
  | { op: "add"; profileId: string; models: ModelInfo[] }
  | { op: "remove"; profileId: string; modelId: string }
  | {
      op: "edit";
      profileId: string;
      modelId: string;
      changes: ModelConfigurationChanges;
      /** 可选的原始字段值。保存时只检查提供的字段，null 表示原来没有该值。 */
      expected?: ModelConfigurationChanges;
    };

/** A host-rebasable settings mutation. Omitted fields preserve latest committed values. */
export type HarnessSettingsPatch = Partial<Omit<HarnessSettings, "profiles" | "pluginToggles">> & {
  providerProfiles?: ProviderProfilesMutation;
  modelConfiguration?: ModelConfigurationMutation;
  /** 对最新配置中唯一的目标模型替换三项单价；省略的单价清空。 */
  modelRates?: { profileId: string; modelId: string; prices: ModelPrices };
  /** Per-key toggle writes, merged with the latest committed toggle map. */
  pluginToggleChanges?: Record<string, boolean>;
};

function profileChanges(previous: ProviderProfile, next: ProviderProfile): Partial<ProviderProfile> | undefined {
  const changes: Partial<ProviderProfile> = {};
  for (const key of Object.keys(next) as (keyof ProviderProfile)[]) {
    if (Object.is(previous[key], next[key])) continue;
    changes[key] = next[key] as never;
  }
  return Object.keys(changes).length > 0 ? changes : undefined;
}

/** Turns a renderer snapshot into a mutation which can be rebased by the host. */
export function diffSettingsSnapshot(
  current: HarnessSettings,
  next: HarnessSettings,
): HarnessSettingsPatch {
  const patch: HarnessSettingsPatch = {};
  for (const key of Object.keys(next)) {
    if (key === "profiles" || key === "pluginToggles") continue;
    const settingsKey = key as keyof Omit<HarnessSettings, "profiles" | "pluginToggles">;
    if (!Object.is(current[settingsKey], next[settingsKey])) {
      patch[settingsKey] = next[settingsKey] as never;
    }
  }

  if (next.pluginToggles && !Object.is(current.pluginToggles, next.pluginToggles)) {
    const toggleChanges: Record<string, boolean> = {};
    const currentToggles = current.pluginToggles ?? {};
    for (const [key, value] of Object.entries(next.pluginToggles)) {
      if (currentToggles[key] !== value) toggleChanges[key] = value;
    }
    if (Object.keys(toggleChanges).length > 0) patch.pluginToggleChanges = toggleChanges;
  }

  const currentById = new Map(current.profiles.map((profile) => [profile.id, profile]));
  const nextById = new Map(next.profiles.map((profile) => [profile.id, profile]));
  const updates: ProviderProfileMutation[] = [];
  for (const profile of next.profiles) {
    const previous = currentById.get(profile.id);
    if (!previous) {
      updates.push({ id: profile.id, create: profile });
    } else {
      const changes = profileChanges(previous, profile);
      if (changes) updates.push({ id: profile.id, changes });
    }
  }
  const removeIds = current.profiles.filter((profile) => !nextById.has(profile.id)).map((profile) => profile.id);
  const order = next.profiles.map((profile) => profile.id);
  const orderChanged = !current.profiles.every((profile, index) => profile.id === order[index]) ||
    current.profiles.length !== order.length;
  const profiles: ProviderProfilesMutation | undefined = updates.length || removeIds.length || orderChanged
    ? { updates, removeIds, order }
    : undefined;
  if (profiles) patch.providerProfiles = profiles;
  return patch;
}

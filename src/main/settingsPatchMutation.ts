import { mergeSettings, type HarnessSettings, type ProviderProfile } from "@innocenceharness/harness-electron";
import type { HarnessSettingsPatch } from "../shared/settingsPatch";
import { applyModelConfiguration } from "./modelConfigurationMutation";

/** Applies a renderer mutation to the settings value committed immediately before it. */
export function applySettingsPatch(
  current: HarnessSettings,
  patch: HarnessSettingsPatch,
): HarnessSettings {
  const { providerProfiles, pluginToggleChanges, modelRates, modelConfiguration, ...fields } = patch;
  const mergedFields = pluginToggleChanges
    ? { ...fields, pluginToggles: { ...(current.pluginToggles ?? {}), ...pluginToggleChanges } }
    : fields;
  let profiles = [...current.profiles];

  if (providerProfiles) {
    const removed = new Set(providerProfiles.removeIds);
    profiles = profiles.filter((profile) => !removed.has(profile.id));
    const byId = new Map(profiles.map((profile) => [profile.id, profile]));
    for (const mutation of providerProfiles.updates ?? []) {
      if (removed.has(mutation.id)) continue;
      const existing = byId.get(mutation.id);
      if (existing && mutation.changes) {
        byId.set(mutation.id, { ...existing, ...mutation.changes });
      } else if (!existing && mutation.create) {
        byId.set(mutation.id, mutation.create as ProviderProfile);
      }
    }
    profiles = profiles.map((profile) => byId.get(profile.id) ?? profile);
    for (const mutation of providerProfiles.updates ?? []) {
      const profile = byId.get(mutation.id);
      if (profile && !profiles.some((candidate) => candidate.id === mutation.id)) profiles.push(profile);
    }
    if (providerProfiles.order) {
      const ordered = providerProfiles.order
        .map((id) => byId.get(id))
        .filter((profile): profile is ProviderProfile => profile !== undefined);
      const orderedIds = new Set(ordered.map((profile) => profile.id));
      profiles = [...ordered, ...profiles.filter((profile) => !orderedIds.has(profile.id))];
    }
  }

  if (modelConfiguration !== undefined) {
    profiles = applyModelConfiguration(profiles, modelConfiguration, patch);
  }

  if (modelRates !== undefined) {
    const { profileId, modelId, prices } = modelRates;
    const matches = profiles.filter((profile) => profile.id === profileId);
    const targets = matches[0]?.models.filter((model) => model.id === modelId);
    if (matches.length !== 1 || targets?.length !== 1) throw new Error("Model is no longer available");
    const keys = ["priceInput", "priceCachedInput", "priceOutput"] as const;
    if (!prices || typeof prices !== "object" || Array.isArray(prices) ||
        Object.keys(prices).some((key) => !keys.some((name) => name === key))) {
      throw new Error("Invalid model rates");
    }
    const updated = { ...targets[0], dirty: true };
    for (const key of keys) {
      const value = prices[key];
      if (value === undefined) delete updated[key];
      else if (!Number.isFinite(value) || value < 0) throw new Error("Invalid model rate");
      else updated[key] = value;
    }
    const profile = matches[0];
    profiles[profiles.indexOf(profile)] = {
      ...profile,
      models: profile.models.map((model) => model === targets[0] ? updated : model),
    };
  }

  return mergeSettings({ ...current, ...mergedFields, profiles });
}

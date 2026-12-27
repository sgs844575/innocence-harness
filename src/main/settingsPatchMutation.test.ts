import { describe, expect, it } from "vitest";
import type { HarnessSettings } from "@innocenceharness/harness-electron";
import { applySettingsPatch } from "./settingsPatchMutation";
import { createSettingsMutationGate } from "./settingsMutationGate";
import { diffSettingsSnapshot } from "../shared/settingsPatch";

const settings = (): HarnessSettings => ({
  profiles: [
    { id: "p1", name: "One", kind: "openai", apiKey: "one", baseURL: "", enabled: true, models: [{ id: "m1", source: "manual" }] },
    { id: "p2", name: "Two", kind: "openai", apiKey: "two", baseURL: "", enabled: true, models: [{ id: "m2", source: "manual" }] },
  ],
  activeProfileId: "p1", activeModel: "m1", workspaceRoot: "", permissionMode: "ask",
});

describe("settings patch mutation", () => {
  it("edits only the selected model rates, preserving zero, the active model and later profile edits", () => {
    const current = settings();
    const target = current.profiles[1];
    target.models.push({ ...target.models[0], id: "m1", name: "Other", contextWindow: 4000 });
    const prices = { priceInput: 0, priceCachedInput: 0.5, priceOutput: 6 };
    const updated = applySettingsPatch(current, { modelRates: { profileId: "p2", modelId: "m1", prices } });
    expect(updated).toMatchObject({ activeProfileId: "p1", activeModel: "m1" });
    expect(updated.profiles[0].models[0].priceInput).toBeUndefined();
    expect(updated.profiles[1].models[1]).toMatchObject({ ...prices, name: "Other", contextWindow: 4000, dirty: true });
    expect(updated.profiles[1].apiKey).toBe(target.apiKey);
    expect(target.models[1]).not.toHaveProperty("priceInput");
    const cleared = applySettingsPatch(updated, { modelRates: { profileId: "p2", modelId: "m1", prices: {} } });
    const saved = JSON.parse(JSON.stringify(cleared.profiles[1].models[1]));
    for (const key of Object.keys(prices)) expect(saved).not.toHaveProperty(key);
  });

  it("rejects disappeared or ambiguous price targets and invalid or unrelated fields", () => {
    const patch = { profileId: "p1", modelId: "m1", prices: { priceInput: 1 } };
    const current = settings();
    for (const prices of [{ priceInput: -1 }, { priceInput: NaN }, { priceInput: Infinity }, { priceInput: 1, name: "invalid" }]) {
      expect(() => applySettingsPatch(current, { modelRates: { ...patch, prices } })).toThrow();
    }
    expect(() => applySettingsPatch(current, { modelRates: { ...patch, modelId: "gone" } })).toThrow();
    current.profiles[0].models.push({ ...current.profiles[0].models[0] });
    expect(() => applySettingsPatch(current, { modelRates: patch })).toThrow();
  });

  it("rebases independent stale profile patches on the latest committed state", () => {
    const first = applySettingsPatch(settings(), {
      providerProfiles: { updates: [{ id: "p1", changes: { name: "Renamed" } }] },
    });
    const second = applySettingsPatch(first, {
      providerProfiles: { updates: [{ id: "p2", changes: { baseURL: "https://example.invalid" } }] },
    });

    expect(second.profiles.find((profile) => profile.id === "p1")?.name).toBe("Renamed");
    expect(second.profiles.find((profile) => profile.id === "p2")?.baseURL).toBe("https://example.invalid");
  });

  it("keeps profiles added by a prior committed mutation when applying stale order", () => {
    const withAdded = applySettingsPatch(settings(), {
      providerProfiles: { updates: [{
        id: "p3",
        create: { id: "p3", name: "Three", kind: "google", apiKey: "", baseURL: "", enabled: true, models: [] },
      }] },
    });
    const rebased = applySettingsPatch(withAdded, {
      providerProfiles: { order: ["p2", "p1"] },
    });

    expect(rebased.profiles.map((profile) => profile.id)).toEqual(["p2", "p1", "p3"]);
  });

  it("includes provider credentials in regular diffs and applies their complete values", () => {
    const current = settings();
    const next = {
      ...current,
      profiles: current.profiles.map((profile) => profile.id === "p1"
        ? { ...profile, apiKey: "replacement-key" }
        : profile),
    };

    const patch = diffSettingsSnapshot(current, next);
    expect(patch.providerProfiles?.updates).toEqual([{
      id: "p1",
      changes: { apiKey: "replacement-key" },
    }]);
    expect(applySettingsPatch(current, patch).profiles.find((profile) => profile.id === "p1")?.apiKey)
      .toBe("replacement-key");
  });

  it("keeps a credential supplied when creating a profile", () => {
    const created = applySettingsPatch(settings(), {
      providerProfiles: { updates: [{
        id: "p3",
        create: {
          id: "p3",
          name: "Three",
          kind: "google",
          apiKey: "created-key",
          baseURL: "",
          enabled: true,
          models: [],
        },
      }] },
    });

    expect(created.profiles.find((profile) => profile.id === "p3")?.apiKey).toBe("created-key");
  });

  it("preserves independent plugin toggles from the same stale renderer snapshot", async () => {
    const current: HarnessSettings = { ...settings(), pluginToggles: { first: true, second: true } };
    const firstSnapshot: HarnessSettings = { ...current, pluginToggles: { first: false, second: true } };
    const secondSnapshot: HarnessSettings = { ...current, pluginToggles: { first: true, second: false } };
    const gate = createSettingsMutationGate();
    let committed: HarnessSettings = current;

    const firstPatch = diffSettingsSnapshot(current, firstSnapshot);
    const secondPatch = diffSettingsSnapshot(current, secondSnapshot);
    expect(firstPatch).toMatchObject({ pluginToggleChanges: { first: false } });
    expect(firstPatch).not.toHaveProperty("pluginToggles");
    expect(secondPatch).toMatchObject({ pluginToggleChanges: { second: false } });

    const firstCommit = gate.enqueue(async () => { committed = applySettingsPatch(committed, firstPatch); });
    const secondCommit = gate.enqueue(async () => { committed = applySettingsPatch(committed, secondPatch); });
    await Promise.all([firstCommit, secondCommit]);

    expect(committed.pluginToggles).toEqual({ first: false, second: false });
  });
});

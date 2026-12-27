import { describe, expect, it } from "vitest";
import { DEFAULT_SETTINGS, type HarnessSettings, type ProviderProfile } from "@innocenceharness/harness-electron";
import { connectionSettingsSnapshot, resolveConnectionTarget } from "./modelConnectionTarget";

function profile(overrides: Partial<ProviderProfile> = {}): ProviderProfile {
  return {
    id: "p1",
    name: "Configured provider",
    kind: "openai",
    apiKey: "hydrated-fixture-key",
    apiKeyRef: "keys/p1.key",
    baseURL: "https://example.invalid/v1",
    enabled: true,
    models: [{ id: "active", source: "manual" }, { id: "selected", source: "manual" }],
    ...overrides,
  };
}

function settings(overrides: Partial<HarnessSettings> = {}): HarnessSettings {
  return {
    ...structuredClone(DEFAULT_SETTINGS),
    profiles: [profile()],
    activeProfileId: "p1",
    activeModel: "active",
    ...overrides,
  };
}

describe("connection target resolution", () => {
  it("accepts the hydrated committed credential with its persisted reference", () => {
    const snapshot = settings();
    expect(resolveConnectionTarget(snapshot, "p1", "selected")).toEqual({
      ok: true,
      profile: snapshot.profiles[0],
      modelId: "selected",
    });
  });

  it("changes only the isolated target copy", () => {
    const snapshot = settings();
    const target = resolveConnectionTarget(snapshot, "p1", "selected");
    if (!target.ok) throw new Error("expected a target");
    const copy = connectionSettingsSnapshot(snapshot, target);
    expect(copy).not.toBe(snapshot);
    expect(copy).toMatchObject({ activeProfileId: "p1", activeModel: "selected" });
    expect(copy.profiles).toBe(snapshot.profiles);
    expect(snapshot.activeModel).toBe("active");
  });

  it("rejects missing or ambiguous profiles before construction", () => {
    expect(resolveConnectionTarget(settings(), "missing", "selected")).toEqual({ ok: false, code: "noProfile" });
    expect(resolveConnectionTarget(settings({ profiles: [profile(), profile()] }), "p1", "selected"))
      .toEqual({ ok: false, code: "noProfile" });
  });

  it("rejects missing, blank, local, and ambiguous models", () => {
    for (const modelId of ["missing", " ", "mock"]) {
      expect(resolveConnectionTarget(settings(), "p1", modelId)).toEqual({ ok: false, code: "noModel" });
    }
    const duplicate = profile({ models: [{ id: "selected", source: "manual" }, { id: "selected", source: "manual" }] });
    expect(resolveConnectionTarget(settings({ profiles: [duplicate] }), "p1", "selected"))
      .toEqual({ ok: false, code: "noModel" });
  });

  it("rejects a blank credential and an invalid endpoint", () => {
    expect(resolveConnectionTarget(settings({ profiles: [profile({ apiKey: "  " })] }), "p1", "selected"))
      .toEqual({ ok: false, code: "noKey" });
    expect(resolveConnectionTarget(settings({ profiles: [profile({ baseURL: "not-a-url" })] }), "p1", "selected"))
      .toEqual({ ok: false, code: "noUrl" });
    expect(resolveConnectionTarget(settings({ profiles: [profile({ baseURL: "file:///tmp/socket" })] }), "p1", "selected"))
      .toEqual({ ok: false, code: "noUrl" });
  });

  it("uses the provider default only when the saved endpoint is empty", () => {
    const target = resolveConnectionTarget(settings({ profiles: [profile({ baseURL: "" })] }), "p1", "selected");
    expect(target.ok).toBe(true);
  });

  it("rejects a model that declares streaming unsupported", () => {
    const target = resolveConnectionTarget(settings({ profiles: [profile({ models: [{ id: "selected", source: "manual", streaming: false }] })] }), "p1", "selected");
    expect(target).toEqual({ ok: false, code: "unsupported" });
  });
});

import { describe, expect, it } from "vitest";
import {
  DEFAULT_SETTINGS,
  mergeSettings,
  type HarnessSettings,
} from "../src/settings";

function normalized(settings: Record<string, unknown>): HarnessSettings {
  return mergeSettings({ profiles: [], ...settings });
}

describe("permissionClassifier literal-true normalization", () => {
  it.each([
    ["missing", {}],
    ["false", { permissionClassifier: false }],
    ["null", { permissionClassifier: null }],
    ["string true", { permissionClassifier: "true" }],
    ["string yes", { permissionClassifier: "yes" }],
    ["number one", { permissionClassifier: 1 }],
    ["truthy object", { permissionClassifier: {} }],
    ["array", { permissionClassifier: [true] }],
  ])("normalizes %s to off", (_label, raw) => {
    expect(normalized(raw).permissionClassifier).toBe(false);
  });

  it("normalizes legacy settings without the flag to off", () => {
    expect(mergeSettings({
      providerId: "mock",
      workspaceRoot: "D:/legacy",
    }).permissionClassifier).toBe(false);
  });

  it("keeps the factory default off and accepts only literal true", () => {
    expect(DEFAULT_SETTINGS.permissionClassifier).toBe(false);
    expect(normalized({ permissionClassifier: true }).permissionClassifier).toBe(true);
  });
});

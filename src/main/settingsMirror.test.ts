import { describe, expect, it } from "vitest";
import { toPersistedSettings, toSettingsMirror } from "./settingsMirror";

describe("settings mirror", () => {
  it("does not treat a stale reference without a hydrated key as configured", () => {
    const mirror = toSettingsMirror({
      profiles: [{
        id: "p1", name: "Stale", kind: "google", apiKey: "", apiKeyRef: "keys/stale.key",
        baseURL: "", enabled: true, models: [{ id: "m1", source: "manual" }],
      }],
      activeProfileId: "p1", activeModel: "m1", workspaceRoot: "", permissionMode: "ask",
    });

    expect(mirror.profiles[0]).toMatchObject({ apiKey: "" });
  });

  it("编辑镜像仍带原值，磁盘副本按配置和引用保留未核实的回退值", () => {
    const source = {
      profiles: [{
        id: "p1", name: "Configured", kind: "google" as const, apiKey: "top-secret", apiKeyRef: "keys/key-1",
        baseURL: "", enabled: true, models: [{ id: "m1", source: "manual" as const }],
      }],
      activeProfileId: "p1", activeModel: "m1", workspaceRoot: "", permissionMode: "ask" as const,
    };
    const mirror = toSettingsMirror(source);

    expect(mirror.profiles[0]).toMatchObject({ apiKey: "top-secret", apiKeyRef: "keys/key-1" });
    const disk = toPersistedSettings(source, new Map());
    expect(disk.profiles[0]).toMatchObject({ apiKey: "", apiKeyRef: "keys/key-1" });
    const fallbacks = new Map([["p1", { ref: "keys/key-1", value: "legacy" }]]);
    expect(toPersistedSettings(source, fallbacks).profiles[0]?.apiKey === "legacy").toBe(true);
    source.profiles[0]!.apiKeyRef = "keys/key-2";
    expect(toPersistedSettings(source, fallbacks).profiles[0]?.apiKey).toBe("");
    expect(source.profiles[0]?.apiKey === "top-secret").toBe(true);
    expect(mirror.profiles[0]?.apiKeyRef).toBe("keys/key-1");
  });
});

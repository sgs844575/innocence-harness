import { describe, expect, it, vi } from "vitest";
import type { HarnessSettings } from "@innocenceharness/harness-electron";
import { secureSettingsUpdate, setProfileCredential } from "./settingsCredentials";
import { createSettingsMutationGate } from "./settingsMutationGate";
import { createSettingsRecovery } from "./settingsRecovery";

const stored = { id: "stored", apiKeyRef: "keys/stored.key" };
const legacy = { id: "legacy", apiKey: "legacy-fixture" };

function fixture(profiles: { id: string; apiKey?: string; apiKeyRef?: string }[]) {
  let disk = JSON.stringify({ profiles });
  let active: HarnessSettings;
  const values = new Map([["keys/stored.key", "stored-fixture"]]);
  const store = {
    read: vi.fn(async (ref: string) => {
      if (!values.has(ref)) throw Object.assign(new Error("missing"), { code: "ENOENT" });
      return values.get(ref)!;
    }),
    write: vi.fn(async (id: string, value: string) => {
      const ref = "keys/" + id + "-new.key";
      values.set(ref, value);
      return ref;
    }),
    delete: vi.fn(async (ref: string) => { values.delete(ref); }),
  };
  const persist = vi.fn(async (settings: HarnessSettings) => { disk = JSON.stringify(settings); });
  const logError = vi.fn();
  const credentials = vi.fn(async () => store);
  const recovery = createSettingsRecovery({
    gate: createSettingsMutationGate(),
    read: async () => disk,
    publish: (settings) => { active = settings; },
    credentials,
    persist,
    logError,
    onRecovered: vi.fn(),
  });
  return {
    recovery, store, credentials, logError, persist,
    disk: () => JSON.parse(disk) as HarnessSettings,
    active: () => active,
    edit: () => secureSettingsUpdate(active, { ...active, uiFontSize: 16 }, store, recovery.persist),
  };
}

describe("多配置凭据迁移", () => {
  it.each(["verify", "persist"])("%s 失败时撤回新引用并保留已核实的旧凭据", async (stage) => {
    const f = fixture([stored, legacy, { id: "other", apiKey: "other-fixture" }]);
    if (stage === "verify") {
      const read = f.store.read.getMockImplementation()!;
      f.store.read.mockImplementation(async (ref) => {
        if (ref === "keys/other-new.key") throw new Error("private-fixture");
        return read(ref);
      });
    } else {
      f.persist.mockRejectedValueOnce(new Error("private-fixture"));
    }
    await f.recovery.initialize();
    expect(f.recovery.ready).toBe(true);
    expect(f.active().profiles[0]?.apiKey === "stored-fixture").toBe(true);
    expect(f.active().profiles.slice(1).every((p) => p.apiKey && !p.apiKeyRef)).toBe(true);
    expect(f.store.delete).toHaveBeenCalledTimes(2);
    expect(f.store.delete).not.toHaveBeenCalledWith(stored.apiKeyRef);
    expect(f.disk().profiles[1]?.apiKey === legacy.apiKey).toBe(true);
    expect(f.persist).toHaveBeenCalledTimes(stage === "verify" ? 0 : 1);
    expect(JSON.stringify(f.logError.mock.calls).includes("-fixture")).toBe(false);
    await f.edit();
    expect(f.disk().profiles[0]?.apiKey).toBe("");
    expect(f.disk().profiles[1]?.apiKey === legacy.apiKey).toBe(true);
  });

  it.each(["open", "read"])("%s 失败时有旧副本可继续使用，普通修改保留引用和副本", async (stage) => {
    const f = fixture([{ ...stored, apiKey: legacy.apiKey }]);
    const failure = new Error("private-fixture");
    if (stage === "open") f.credentials.mockRejectedValueOnce(failure);
    else f.store.read.mockRejectedValueOnce(failure);
    await f.recovery.initialize();
    expect(f.recovery.ready).toBe(true);
    expect(f.active().profiles[0]?.apiKey === legacy.apiKey).toBe(true);
    expect(f.persist).not.toHaveBeenCalled();
    await f.edit();
    expect(f.disk().profiles[0]?.apiKey === legacy.apiKey).toBe(true);
    expect(f.disk().profiles[0]?.apiKeyRef).toBe(stored.apiKeyRef);
    expect(f.store.write).not.toHaveBeenCalled();
    expect(f.store.delete).not.toHaveBeenCalled();
    expect(JSON.stringify(f.logError.mock.calls).includes("-fixture")).toBe(false);
  });

  it("一个引用暂不可读时禁止写入，恢复后再迁移其余配置，重复启动不重写", async () => {
    const f = fixture([legacy, stored]);
    const read = f.store.read.getMockImplementation()!;
    f.store.read.mockImplementation(async (key) => {
      if (key === stored.apiKeyRef) throw new Error("private-fixture");
      return read(key);
    });
    await f.recovery.initialize();
    expect(f.recovery.ready).toBe(false);
    expect(f.persist).not.toHaveBeenCalled();
    expect(f.store.delete).toHaveBeenCalledTimes(f.store.write.mock.calls.length);
    expect(f.store.delete).not.toHaveBeenCalledWith(stored.apiKeyRef);
    f.store.read.mockImplementation(read);
    await f.recovery.retry();
    expect(f.recovery.ready).toBe(true);
    expect(f.active().profiles[1]?.apiKey === "stored-fixture").toBe(true);
    expect(f.disk().profiles.every((p) => !p.apiKey && p.apiKeyRef)).toBe(true);
    await f.recovery.initialize();
    expect(f.persist).toHaveBeenCalledOnce();
  });

  it("同时迁移其他配置时保留冲突副本，换密钥提交失败后也不能在下次编辑时误删", async () => {
    const f = fixture([{ ...stored, apiKey: "prior-fixture" }, legacy]);
    await f.recovery.initialize();
    expect(f.active().profiles[0]?.apiKey === "stored-fixture").toBe(true);
    expect(f.disk().profiles[0]?.apiKey === "prior-fixture").toBe(true);
    expect(f.disk().profiles[1]?.apiKey).toBe("");
    f.persist.mockRejectedValueOnce(new Error("private-fixture"));
    await expect(setProfileCredential(f.active(), "stored", "replacement-fixture", f.store, f.recovery.persist))
      .rejects.toThrow(/^settings write failed$/);
    await f.edit();
    expect(f.disk().profiles[0]?.apiKey === "prior-fixture").toBe(true);
    expect(f.store.delete).toHaveBeenCalledExactlyOnceWith("keys/stored-new.key");
  });

  it("同一旧文件有多个引用，只有带副本的一项迁移，其余仍能找回", async () => {
    const missing = "keys/missing.key";
    const f = fixture([{ ...legacy, apiKeyRef: missing }, { id: "empty", apiKeyRef: missing }]);
    await f.recovery.initialize();
    expect(f.disk().profiles[0]?.apiKeyRef).toBe("keys/legacy-new.key");
    expect(f.disk().profiles[0]?.apiKey).toBe("");
    expect(f.disk().profiles[1]?.apiKeyRef).toBe(missing);
    await f.recovery.initialize();
    expect(f.persist).toHaveBeenCalledOnce();
    expect(f.store.delete).not.toHaveBeenCalled();
  });
});

import { describe, expect, it, vi } from "vitest";
import type { HarnessSettings } from "@innocenceharness/harness-electron";
import { hydrateCredentials, secureSettingsUpdate, setProfileCredential, type CredentialStorePort } from "./settingsCredentials";

const base = (profile: Partial<HarnessSettings["profiles"][number]> = {}): HarnessSettings => ({
  profiles: [{
    id: "p1", name: "Provider", kind: "openai", apiKey: "", baseURL: "", enabled: true,
    models: [{ id: "m1", source: "manual" }], ...profile,
  }],
  activeProfileId: "p1", activeModel: "m1", workspaceRoot: "", permissionMode: "ask",
});

const missing = () => Object.assign(new Error("missing"), { code: "ENOENT" });

describe("settings credential coordination", () => {
  it("migrates legacy plaintext credentials to a secure reference", async () => {
    const store: CredentialStorePort = { read: vi.fn().mockResolvedValue("old-key"), write: vi.fn().mockResolvedValue("keys/p1.key"), delete: vi.fn() };
    const result = await hydrateCredentials(base({ apiKey: "old-key" }), store);

    expect(store.write).toHaveBeenCalledWith("p1", "old-key");
    expect(store.read).toHaveBeenCalledWith("keys/p1.key");
    expect(result.migrated).toBe(true);
    expect(result.settings.profiles[0]).toMatchObject({ apiKey: "old-key", apiKeyRef: "keys/p1.key" });
  });

  it("迁移失败时保留旧值和其他设置，错误不含底层异常", async () => {
    const store: CredentialStorePort = {
      read: vi.fn(),
      write: vi.fn().mockRejectedValue(new Error("storage failed")),
      delete: vi.fn(),
    };
    const result = await hydrateCredentials({
      ...base({ apiKey: "legacy-key", name: "Keep profile" }),
      workspaceRoot: "D:/keep",
      themeMode: "dark",
    }, store);

    expect(result.settings.profiles[0]?.name).toBe("Keep profile");
    expect(result.settings.profiles[0]?.apiKey).toBe("legacy-key");
    expect(result.settings.profiles[0]?.apiKeyRef).toBeUndefined();
    expect(result.settings.workspaceRoot).toBe("D:/keep");
    expect(result.settings.themeMode).toBe("dark");
    expect(result.migrated).toBe(false);
    expect(result.errors).toEqual(["credential migration failed"]);
  });


  it("restores a referenced credential for the host runtime", async () => {
    const store: CredentialStorePort = { read: vi.fn().mockResolvedValue("stored-key"), write: vi.fn(), delete: vi.fn() };
    const result = await hydrateCredentials(base({ apiKeyRef: "keys/p1.key" }), store);

    expect(store.read).toHaveBeenCalledWith("keys/p1.key");
    expect(result.settings.profiles[0]?.apiKey).toBe("stored-key");
    expect(result.migrated).toBe(false);
  });

  it("两份内容不一致时仍使用可读引用，保留旧副本", async () => {
    const store: CredentialStorePort = { read: vi.fn().mockResolvedValue("stored-key"), write: vi.fn(), delete: vi.fn() };
    const result = await hydrateCredentials(base({ apiKey: "old-key", apiKeyRef: "keys/p1.key" }), store);

    expect(result.settings.profiles[0]?.apiKey).toBe("stored-key");
    expect(result.migrated).toBe(false);
    expect(result.fallbacks.get("p1")?.value === "old-key").toBe(true);
    expect(store.write).not.toHaveBeenCalled();
  });

  it("migrates a legacy key when its stale secure reference cannot be read", async () => {
    const store: CredentialStorePort = {
      read: vi.fn().mockRejectedValueOnce(missing()).mockResolvedValue("legacy-key"),
      write: vi.fn().mockResolvedValue("keys/p2.key"),
      delete: vi.fn(),
    };
    const result = await hydrateCredentials(base({ apiKey: "legacy-key", apiKeyRef: "keys/p1.key" }), store);

    expect(store.write).toHaveBeenCalledWith("p1", "legacy-key");
    expect(result.settings.profiles[0]).toMatchObject({ apiKey: "legacy-key", apiKeyRef: "keys/p2.key" });
    expect(result.migrated).toBe(true);
    expect(result.errors).toEqual([]);
    expect(result.obsoleteRefs).toEqual(["keys/p1.key"]);
  });

  it("honors an empty credential in a complete settings update", async () => {
    const store: CredentialStorePort = { read: vi.fn(), write: vi.fn(), delete: vi.fn() };
    const previous = base({ apiKey: "stored-key", apiKeyRef: "keys/p1.key" });
    const result = await secureSettingsUpdate(previous, base(), store);

    expect(result.profiles[0]).toMatchObject({ apiKey: "", apiKeyRef: undefined });
    expect(store.write).not.toHaveBeenCalled();
    expect(store.delete).toHaveBeenCalledWith("keys/p1.key");
  });

  it("stores a replacement credential then deletes the previous reference", async () => {
    const store: CredentialStorePort = { read: vi.fn().mockResolvedValue("new-key"), write: vi.fn().mockResolvedValue("keys/p2.key"), delete: vi.fn() };
    const previous = base({ apiKey: "old-key", apiKeyRef: "keys/p1.key" });
    const result = await secureSettingsUpdate(previous, base({ apiKey: "new-key" }), store);

    expect(result.profiles[0]).toMatchObject({ apiKey: "new-key", apiKeyRef: "keys/p2.key" });
    expect(store.write).toHaveBeenCalledWith("p1", "new-key");
    expect(store.delete).toHaveBeenCalledWith("keys/p1.key");
  });

  it("does not delete the old reference and removes the new reference when durable commit fails", async () => {
    const store: CredentialStorePort = {
      read: vi.fn().mockResolvedValue("new-key"),
      write: vi.fn().mockResolvedValue("keys/new.key"),
      delete: vi.fn().mockResolvedValue(undefined),
    };
    const previous = base({ apiKey: "old-key", apiKeyRef: "keys/old.key" });

    await expect(
      secureSettingsUpdate(previous, base({ apiKey: "new-key" }), store, async () => {
        throw new Error("settings write failed");
      }),
    ).rejects.toThrow("settings write failed");

    expect(store.delete).toHaveBeenCalledWith("keys/new.key");
    expect(store.delete).not.toHaveBeenCalledWith("keys/old.key");
  });

  it("does not delete the old reference and removes a newly written key when credential commit fails", async () => {
    const store: CredentialStorePort = {
      read: vi.fn().mockResolvedValue("new-key"),
      write: vi.fn().mockResolvedValue("keys/new.key"),
      delete: vi.fn().mockResolvedValue(undefined),
    };
    const previous = base({ apiKey: "old-key", apiKeyRef: "keys/old.key" });

    await expect(
      setProfileCredential(previous, "p1", "new-key", store, async () => {
        throw new Error("settings write failed");
      }),
    ).rejects.toThrow("settings write failed");

    expect(store.delete).toHaveBeenCalledWith("keys/new.key");
    expect(store.delete).not.toHaveBeenCalledWith("keys/old.key");
  });

  it("缺少凭据文件时不清空引用，普通编辑也保留原引用", async () => {
    const store: CredentialStorePort = {
      read: vi.fn().mockRejectedValue(missing()),
      write: vi.fn(),
      delete: vi.fn(),
    };
    const result = await hydrateCredentials(base({ apiKeyRef: "keys/stale.key" }), store);

    expect(result.settings.profiles[0]).toMatchObject({ apiKey: "", apiKeyRef: "keys/stale.key" });
    expect(result.migrated).toBe(false);
    expect(result.errors).toEqual(["credential read failed"]);
    const updated = await secureSettingsUpdate(result.settings, base(), store);
    expect(updated.profiles[0]?.apiKeyRef).toBe("keys/stale.key");
    expect(store.delete).not.toHaveBeenCalled();
  });


  it("deletes references for removed profiles only after the durable commit", async () => {
    const events: string[] = [];
    const store: CredentialStorePort = {
      read: vi.fn(),
      write: vi.fn(),
      delete: vi.fn().mockImplementation(async (ref: string) => { events.push(`delete:${ref}`); }),
    };
    await secureSettingsUpdate(
      base({ apiKey: "old-key", apiKeyRef: "keys/p1.key" }),
      { ...base(), profiles: [] },
      store,
      async () => { events.push("commit"); },
    );

    expect(events).toEqual(["commit", "delete:keys/p1.key"]);
  });

  it("updates and clears a single profile credential while returning its complete value", async () => {
    const store: CredentialStorePort = { read: vi.fn().mockResolvedValue("new-key"), write: vi.fn().mockResolvedValue("keys/p2.key"), delete: vi.fn() };
    const updated = await setProfileCredential(base({ apiKey: "old-key", apiKeyRef: "keys/p1.key" }), "p1", "new-key", store);
    expect(updated.profiles[0]).toMatchObject({ apiKey: "new-key", apiKeyRef: "keys/p2.key" });
    expect(store.delete).toHaveBeenCalledWith("keys/p1.key");

    const cleared = await setProfileCredential(updated, "p1", "", store);
    expect(cleared.profiles[0]).toMatchObject({ apiKey: "", apiKeyRef: undefined });
    expect(store.delete).toHaveBeenCalledWith("keys/p2.key");
  });

  it.each(["settings", "credential"])("%s 写入后读回不一致时拒绝提交，只撤回新引用", async (mode) => {
    const previous = base({ apiKey: "old-key", apiKeyRef: "keys/old.key" });
    const store = {
      read: vi.fn().mockResolvedValue("mismatch"),
      write: vi.fn().mockResolvedValue("keys/new.key"),
      delete: vi.fn(),
    };
    const commit = vi.fn();
    const save = mode === "settings"
      ? secureSettingsUpdate(previous, base({ apiKey: "new-key" }), store, commit)
      : setProfileCredential(previous, "p1", "new-key", store, commit);
    await expect(save).rejects.toThrow(/^credential storage failed$/);
    expect(store.read).toHaveBeenCalledExactlyOnceWith("keys/new.key");
    expect(commit).not.toHaveBeenCalled();
    expect(store.delete).toHaveBeenCalledExactlyOnceWith("keys/new.key");
  });

  it.each(["settings", "credential"])("%s 替换密钥时不能删除其他配置仍在使用的引用", async (mode) => {
    const previous = base({ apiKey: "old-key", apiKeyRef: "keys/old.key" });
    previous.profiles.push({ ...previous.profiles[0]!, id: "p2", apiKeyRef: "keys/OLD.key" });
    const store = {
      read: vi.fn().mockResolvedValue("new-key"),
      write: vi.fn().mockResolvedValue("keys/new.key"),
      delete: vi.fn(),
    };
    const next = structuredClone(previous);
    next.profiles[0]!.apiKey = "new-key";
    const result = mode === "settings"
      ? await secureSettingsUpdate(previous, next, store)
      : await setProfileCredential(previous, "p1", "new-key", store);
    expect(store.delete).not.toHaveBeenCalled();
    expect(result.profiles[1]?.apiKeyRef).toBe("keys/OLD.key");
  });

  it("批量更新后一个配置写入失败时只撤回已新建的引用，不透出底层异常", async () => {
    const previous = base({ apiKey: "old-key", apiKeyRef: "keys/old.key" });
    const next = base({ apiKey: "new-key" });
    next.profiles.push({ ...next.profiles[0]!, id: "p2" });
    const store = {
      read: vi.fn().mockResolvedValue("new-key"),
      write: vi.fn().mockResolvedValueOnce("keys/new.key").mockRejectedValue(new Error("private-fixture")),
      delete: vi.fn(),
    };
    const commit = vi.fn();
    await expect(secureSettingsUpdate(previous, next, store, commit)).rejects.toThrow(/^credential storage failed$/);
    expect(commit).not.toHaveBeenCalled();
    expect(store.delete).toHaveBeenCalledExactlyOnceWith("keys/new.key");
  });

  it("返回的引用与旧文件重名时拒绝提交，回滚不能删除原文件", async () => {
    const previous = base({ apiKey: "old-key", apiKeyRef: "keys/old.key" });
    const store = { read: vi.fn(), write: vi.fn().mockResolvedValue("keys/OLD.key"), delete: vi.fn() };
    const commit = vi.fn();
    await expect(setProfileCredential(previous, "p1", "new-key", store, commit))
      .rejects.toThrow(/^credential storage failed$/);
    expect(commit).not.toHaveBeenCalled();
    expect(store.delete).not.toHaveBeenCalled();
  });

  it.each(["invalid", "empty"])("%s 引用无副本时保留为未配置，用户仍能编辑", async (stage) => {
    const store = {
      read: stage === "empty" ? vi.fn().mockResolvedValue("") :
        vi.fn().mockRejectedValue(Object.assign(new Error("invalid"), { code: "ERR_INVALID_CREDENTIAL_REF" })),
      write: vi.fn(), delete: vi.fn(),
    };
    const result = await hydrateCredentials(base({ apiKeyRef: "keys/stale.key" }), store);
    expect(result.settings.profiles[0]).toMatchObject({ apiKey: "", apiKeyRef: "keys/stale.key" });
    expect(result.migrated).toBe(false);
    expect(store.write).not.toHaveBeenCalled();
    expect(store.delete).not.toHaveBeenCalled();
  });

  it("引用文件内容为空时保留现有副本，不用空值覆盖", async () => {
    const store = { read: vi.fn().mockResolvedValue(""), write: vi.fn(), delete: vi.fn() };
    const result = await hydrateCredentials(base({ apiKey: "legacy-key", apiKeyRef: "keys/blank.key" }), store);
    expect(result.settings.profiles[0]?.apiKey === "legacy-key").toBe(true);
    expect(result.fallbacks.get("p1")?.value === "legacy-key").toBe(true);
    expect(result.migrated).toBe(false);
    expect(store.write).not.toHaveBeenCalled();
  });
});

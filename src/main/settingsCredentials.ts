import type { HarnessSettings } from "@innocenceharness/harness-electron";
import { credentialFallbacksOf, type CredentialFallbacks } from "./settingsMirror";

export interface CredentialStorePort {
  read(ref: string): Promise<string>;
  write(profileId: string, value: string): Promise<string>;
  delete(ref: string): Promise<void>;
}

interface CredentialChanges {
  settings: HarnessSettings;
  createdRefs: string[];
  obsoleteRefs: string[];
}

export interface HydratedCredentials extends CredentialChanges {
  migrated: boolean;
  errors: string[];
  fallbacks: CredentialFallbacks;
}

export type DurableSettingsCommit = (settings: HarnessSettings) => Promise<void>;

export async function removeRefs(store: CredentialStorePort, refs: string[]) {
  await Promise.all(refs.map(async (ref) => {
    try { await store.delete(ref); } catch { /* 单个残留引用不影响其余清理或已提交的配置。 */ }
  }));
}

function references(settings: HarnessSettings) {
  return new Set(settings.profiles.flatMap(({ apiKeyRef }) => apiKeyRef ? [apiKeyRef] : []));
}

/** 同一文件在大小写不敏感的卷上可能有多种写法。仅在保护现有文件时忽略大小写。 */
function protectedRefs(refs: Set<string>) {
  return new Set(Array.from(refs, (ref) => ref.toLowerCase()));
}

/** 迁移和两种保存入口都必须先验证整批新引用。旧引用只能在配置提交后清理。 */
async function prepareCredentials(
  previous: HarnessSettings,
  candidate: HarnessSettings,
  changed: Set<string>,
  store: CredentialStorePort,
): Promise<CredentialChanges> {
  const old = references(previous);
  const reserved = protectedRefs(old);
  const createdRefs: string[] = [];
  const settings = { ...candidate, profiles: [...candidate.profiles] };
  try {
    for (const [index, profile] of settings.profiles.entries()) {
      if (!changed.has(profile.id)) continue;
      let apiKeyRef: string | undefined;
      if (profile.apiKey) {
        apiKeyRef = await store.write(profile.id, profile.apiKey);
        if (!apiKeyRef || reserved.has(apiKeyRef.toLowerCase())) throw new Error("Invalid credential reference");
        createdRefs.push(apiKeyRef);
        reserved.add(apiKeyRef.toLowerCase());
        if (await store.read(apiKeyRef) !== profile.apiKey) throw new Error("Credential verification failed");
      }
      settings.profiles[index] = { ...profile, apiKeyRef };
    }
  } catch {
    await removeRefs(store, createdRefs);
    throw new Error("credential storage failed");
  }
  const retained = protectedRefs(references(settings));
  const obsoleteRefs = [...old].filter((ref) => !retained.has(ref.toLowerCase()));
  return { settings, createdRefs, obsoleteRefs };
}

/** 先读完已有凭据，再尝试整体迁移。引用暂时不可读且无副本时交由设置恢复入口重试。 */
export async function hydrateCredentials(
  settings: HarnessSettings,
  store: CredentialStorePort,
): Promise<HydratedCredentials> {
  const profiles = [...settings.profiles];
  const fallbacks = credentialFallbacksOf(settings);
  const errors = new Set<string>();
  const migrate = new Set<string>();
  let matched = false;
  for (const [index, profile] of profiles.entries()) {
    const { apiKeyRef, apiKey, id } = profile;
    if (!apiKeyRef) {
      if (apiKey) migrate.add(id);
      continue;
    }
    try {
      const value = await store.read(apiKeyRef);
      if (typeof value !== "string") throw new Error("Invalid credential");
      if (!value) {
        // 空文件仍可由用户重新配置，不能覆盖已有回退值。
        errors.add("credential read failed");
        continue;
      }
      profiles[index] = { ...profile, apiKey: value };
      if (value === apiKey) {
        fallbacks.delete(id);
        matched = true;
      }
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code;
      const missing = code === "ENOENT" || code === "ERR_INVALID_CREDENTIAL_REF";
      if (!missing && !apiKey) throw new Error("credential read failed");
      if (missing && apiKey) migrate.add(id);
      else errors.add("credential read failed");
    }
  }
  const resolved = { ...settings, profiles };
  try {
    const changes = await prepareCredentials(settings, resolved, migrate, store);
    for (const id of migrate) fallbacks.delete(id);
    return { ...changes, migrated: matched || migrate.size > 0, errors: [...errors], fallbacks };
  } catch {
    errors.add("credential migration failed");
    return {
      settings: resolved, migrated: false, errors: [...errors],
      createdRefs: [], obsoleteRefs: [], fallbacks: credentialFallbacksOf(settings),
    };
  }
}

async function commitCredentials(
  previous: HarnessSettings,
  candidate: HarnessSettings,
  changed: Set<string>,
  store: CredentialStorePort,
  commit: DurableSettingsCommit,
): Promise<HarnessSettings> {
  const changes = await prepareCredentials(previous, candidate, changed, store);
  try {
    await commit(changes.settings);
  } catch {
    await removeRefs(store, changes.createdRefs);
    throw new Error("settings write failed");
  }
  await removeRefs(store, changes.obsoleteRefs);
  return changes.settings;
}

/** 完整设置中的引用只能来自宿主。普通编辑不应丢弃暂时缺失的引用或改写迁移失败的旧值。 */
export async function secureSettingsUpdate(
  previous: HarnessSettings,
  next: HarnessSettings,
  store: CredentialStorePort | (() => Promise<CredentialStorePort>),
  commit: DurableSettingsCommit = async () => undefined,
): Promise<HarnessSettings> {
  const priorById = new Map(previous.profiles.map((profile) => [profile.id, profile]));
  const changed = new Set<string>();
  const profiles = next.profiles.map((profile) => {
    const prior = priorById.get(profile.id);
    priorById.delete(profile.id);
    const apiKey = profile.apiKey ?? "";
    if ((prior?.apiKey ?? "") !== apiKey) changed.add(profile.id);
    return { ...profile, apiKey, apiKeyRef: prior?.apiKeyRef };
  });
  const candidate = { ...next, profiles };
  // 引用只继承自同号配置。未改密钥也未删除引用时，只需原子提交普通设置。
  if (!changed.size && ![...priorById.values()].some(profile => profile.apiKeyRef)) {
    try { await commit(candidate); }
    catch { throw new Error("settings write failed"); }
    return candidate;
  }
  const credentials = typeof store === "function" ? await store() : store;
  return commitCredentials(previous, candidate, changed, credentials, commit);
}

/** 显式保存单项密钥时，即使值相同也允许用已验证的新引用替换冲突项。 */
export async function setProfileCredential(
  settings: HarnessSettings,
  profileId: string,
  value: string,
  store: CredentialStorePort,
  commit: DurableSettingsCommit = async () => undefined,
): Promise<HarnessSettings> {
  if (!settings.profiles.some((profile) => profile.id === profileId)) throw new Error("profile not found");
  const profiles = settings.profiles.map((profile) => profile.id === profileId ? { ...profile, apiKey: value } : profile);
  return commitCredentials(settings, { ...settings, profiles }, new Set([profileId]), store, commit);
}

import { DEFAULT_SETTINGS, mergeSettings, type HarnessSettings } from "@innocenceharness/harness-electron";
import { hydrateCredentials, removeRefs, type CredentialStorePort, type DurableSettingsCommit } from "./settingsCredentials";
import { credentialFallbacksOf, toPersistedSettings, type CredentialFallbacks } from "./settingsMirror";
import type { SettingsMutationGate } from "./settingsMutationGate";

interface SettingsPorts {
  gate: SettingsMutationGate;
  read(): Promise<string>;
  credentials(): Promise<CredentialStorePort>;
  persist: DurableSettingsCommit;
  logError(message: string): void;
  publish(settings: HarnessSettings): void;
  onRecovered(): void;
}

/** 草稿和凭据都按配置编号定位。加载与写回必须保持一对一。 */
export function assertProfileIds(settings: HarnessSettings): void {
  const ids = new Set<string>();
  for (const { id } of settings.profiles) {
    if (!id.trim() || ids.has(id)) throw new Error("Invalid profile identifier");
    ids.add(id);
  }
}

function decode(text: string): HarnessSettings {
  const raw: unknown = JSON.parse(text);
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) throw new Error("Invalid settings");
  const merged = mergeSettings(raw);
  // 旧格式没有 profiles，仍交由原有迁移逻辑处理。已有列表不能因坏记录被静默丢弃。
  if ("profiles" in raw && (!Array.isArray(raw.profiles) || raw.profiles.length !== merged.profiles.length)) {
    throw new Error("Invalid profiles");
  }
  assertProfileIds(merged);
  return merged;
}

async function load(ports: SettingsPorts, firstRun: boolean): Promise<{
  settings: HarnessSettings;
  fallbacks: CredentialFallbacks;
}> {
  let text: string;
  try {
    text = await ports.read();
  } catch (error) {
    // 已知旧文件不可读之后，替换文件期间的短暂无文件不能解除写保护。
    if (firstRun && (error as NodeJS.ErrnoException)?.code === "ENOENT") {
      return { settings: DEFAULT_SETTINGS, fallbacks: new Map() };
    }
    throw error;
  }

  const merged = decode(text);
  // 只有需要读取引用或迁移旧值时才触碰私有存储。无密钥的设置可独立加载。
  if (!merged.profiles.some(profile => profile.apiKeyRef || profile.apiKey)) {
    return { settings: merged, fallbacks: new Map() };
  }
  let store: CredentialStorePort;
  try {
    store = await ports.credentials();
  } catch {
    if (merged.profiles.some((profile) => profile.apiKeyRef && !profile.apiKey)) {
      throw new Error("credential read failed");
    }
    ports.logError("credential storage unavailable");
    return { settings: merged, fallbacks: credentialFallbacksOf(merged) };
  }
  const hydrated = await hydrateCredentials(merged, store);
  if (hydrated.errors.length) ports.logError("credential hydration failed");
  if (!hydrated.migrated) return hydrated;
  try {
    await ports.persist(toPersistedSettings(hydrated.settings, hydrated.fallbacks));
  } catch {
    // 只还原本次生成的引用，不能丢掉其他配置已从原引用读回的密钥。
    await removeRefs(store, hydrated.createdRefs);
    ports.logError("credential migration failed");
    const created = new Set(hydrated.createdRefs);
    const profiles = hydrated.settings.profiles.map((profile, index) =>
      profile.apiKeyRef && created.has(profile.apiKeyRef) ? merged.profiles[index]! : profile);
    return { settings: { ...merged, profiles }, fallbacks: credentialFallbacksOf(merged) };
  }
  await removeRefs(store, hydrated.obsoleteRefs);
  return hydrated;
}

/** 启动失败时只给宿主启动流程提供默认值，不能将其视作已确认的用户设置。 */
export function createSettingsRecovery(ports: SettingsPorts) {
  let ready = false;
  let pending: Promise<void> | undefined;
  let fallbacks: CredentialFallbacks = new Map();

  async function restore(firstRun: boolean) {
    const loaded = await load(ports, firstRun);
    ports.publish(loaded.settings);
    fallbacks = loaded.fallbacks;
    ready = true;
  }

  function assertReady() {
    if (!ready) throw new Error("Settings are unavailable");
  }

  return {
    get ready() { return ready; },
    assertReady,
    async persist(settings: HarnessSettings) {
      assertReady();
      const disk = toPersistedSettings(settings, fallbacks);
      await ports.persist(disk);
      fallbacks = credentialFallbacksOf(disk);
    },
    async initialize() {
      ready = false;
      fallbacks.clear();
      try {
        await restore(true);
      } catch {
        ports.logError("settings load failed");
        ports.publish(DEFAULT_SETTINGS);
      }
    },
    /** 只有显式读取设置可重试。并发请求共用一次磁盘读取和凭据迁移。 */
    retry() {
      pending ??= ports.gate.enqueue(async () => {
        if (ready) return;
        try {
          await restore(false);
        } catch {
          ports.logError("settings reload failed");
          throw new Error("Settings are unavailable");
        }
        try {
          ports.onRecovered();
        } catch {
          // 恢复已完成，窗口刚关闭等通知失败不应让界面误判为读取失败。
          ports.logError("settings recovery notification failed");
        }
      }).finally(() => { pending = undefined; });
      return pending;
    },
  };
}

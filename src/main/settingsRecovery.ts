import { DEFAULT_SETTINGS, mergeSettings, type HarnessSettings } from "@innocenceharness/harness-electron";
import { hydrateCredentials, type CredentialStorePort, type DurableSettingsCommit } from "./settingsCredentials";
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

async function removeRefs(store: CredentialStorePort, refs: string[]) {
  await Promise.all(refs.map(async (ref) => {
    try { await store.delete(ref); } catch { /* 单个残留引用不影响其余清理或已提交的配置。 */ }
  }));
}

async function load(ports: SettingsPorts, firstRun: boolean): Promise<HarnessSettings> {
  let text: string;
  try {
    text = await ports.read();
  } catch (error) {
    // 已知旧文件不可读之后，替换文件期间的短暂无文件不能解除写保护。
    if (firstRun && (error as NodeJS.ErrnoException)?.code === "ENOENT") return DEFAULT_SETTINGS;
    throw error;
  }

  const merged = decode(text);
  try {
    const store = await ports.credentials();
    const hydrated = await hydrateCredentials(merged, store);
    if (hydrated.errors.length) ports.logError("credential hydration failed");
    if (hydrated.migrated && !hydrated.errors.length) {
      try {
        await ports.persist(hydrated.settings);
      } catch (error) {
        await removeRefs(store, hydrated.createdRefs);
        throw error;
      }
      await removeRefs(store, hydrated.obsoleteRefs);
    }
    return hydrated.settings;
  } catch {
    // 迁移失败仍保留已读到的配置，后续启动可重试。异常可能含密钥或本机路径。
    ports.logError("credential migration failed");
    return merged;
  }
}

/** 启动失败时只给宿主启动流程提供默认值，不能将其视作已确认的用户设置。 */
export function createSettingsRecovery(ports: SettingsPorts) {
  let ready = false;
  let pending: Promise<void> | undefined;

  function assertReady() {
    if (!ready) throw new Error("Settings are unavailable");
  }

  return {
    get ready() { return ready; },
    assertReady,
    async initialize() {
      ready = false;
      try {
        ports.publish(await load(ports, true));
        ready = true;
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
          const snapshot = await load(ports, false);
          ports.publish(snapshot);
          ready = true;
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

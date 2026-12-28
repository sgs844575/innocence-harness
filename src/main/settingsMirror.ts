import { modelEffortFixed, type HarnessSettings as DomainSettings, type ModelInfo, type ProviderProfile } from "@innocenceharness/harness-electron";
import type { HarnessSettings as SettingsMirror, ModelInfo as EditorModel } from "../shared/ipc";

export function toModelMirror(profile: Pick<ProviderProfile, "name" | "apiFormat">, model: ModelInfo): EditorModel {
  return modelEffortFixed(profile, model) ? { ...model, reasoningEffortFixed: true } : model;
}

export function toSettingsMirror(settings: DomainSettings): SettingsMirror {
  const mirror: SettingsMirror = structuredClone(settings);
  // 编辑非活动模型时也需要相同的接口限制。该提示只发往界面，不写入设置。
  for (const profile of mirror.profiles) profile.models = profile.models.map((model) => toModelMirror(profile, model));
  return mirror;
}

/** 仅保留旧文件中未能核实的副本。它可能与实际使用的凭据不同，不能从编辑镜像反推。 */
export type CredentialFallbacks = Map<string, { ref: string; value: string }>;

export function credentialFallbacksOf(disk: DomainSettings): CredentialFallbacks {
  const fallbacks: CredentialFallbacks = new Map();
  for (const { id, apiKey, apiKeyRef } of disk.profiles) {
    if (apiKey && apiKeyRef) fallbacks.set(id, { ref: apiKeyRef, value: apiKey });
  }
  return fallbacks;
}

/** 只接收宿主已核验的配置及随同加载的回退值。换密钥、清除或删除配置后不复用旧副本。 */
export function toPersistedSettings(settings: DomainSettings, fallbacks: CredentialFallbacks): DomainSettings {
  const disk = structuredClone(settings);
  for (const profile of disk.profiles) {
    if (!profile.apiKeyRef) continue;
    const fallback = fallbacks.get(profile.id);
    profile.apiKey = fallback?.ref === profile.apiKeyRef ? fallback.value : "";
  }
  return disk;
}

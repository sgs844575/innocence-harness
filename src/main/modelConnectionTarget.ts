import {
  MOCK_MODEL, MOCK_PROFILE_ID, modelRequestSettings, unsupportedModelRequest, type HarnessSettings, type ProviderProfile,
} from "@innocenceharness/harness-electron";
import type { ModelConnectionFailureCode } from "../shared/ipc";

export type ConnectionTarget =
  | { ok: true; profile: ProviderProfile; modelId: string }
  | { ok: false; code: ModelConnectionFailureCode };

function failure(code: ModelConnectionFailureCode): ConnectionTarget {
  return { ok: false, code };
}

/** 从已提交且已水合的内存快照解析唯一目标；不读取磁盘，不改变活动选择。 */
export function resolveConnectionTarget(snapshot: HarnessSettings, profileId: string, modelId: string): ConnectionTarget {
  if (!snapshot || !Array.isArray(snapshot.profiles)) return failure("noProfile");
  const profiles = snapshot.profiles.filter((profile) => profile.id === profileId);
  const profile = profiles[0];
  if (profiles.length !== 1 || !profile || profile.id === MOCK_PROFILE_ID || !profile.enabled) return failure("noProfile");
  if (!modelId || !modelId.trim() || modelId === MOCK_MODEL) return failure("noModel");
  const models = profile.models.filter((model) => model.id === modelId);
  if (models.length !== 1 || !models[0]) return failure("noModel");
  if (!profile.apiKey.trim()) return failure("noKey");
  const explicitEndpoint = profile.baseURL.trim();
  if (explicitEndpoint) {
    let endpoint: URL;
    try {
      endpoint = new URL(explicitEndpoint);
    } catch {
      return failure("noUrl");
    }
    if (endpoint.protocol !== "http:" && endpoint.protocol !== "https:") return failure("noUrl");
  }
  if (unsupportedModelRequest(profile, modelRequestSettings(profile, modelId, snapshot.reasoningEffort))) return failure("unsupported");
  return { ok: true, profile, modelId };
}

/** 仅替换隔离副本中的活动目标，保留凭据引用及其余已提交配置。 */
export function connectionSettingsSnapshot(snapshot: HarnessSettings, target: Extract<ConnectionTarget, { ok: true }>): HarnessSettings {
  return { ...snapshot, activeProfileId: target.profile.id, activeModel: target.modelId };
}

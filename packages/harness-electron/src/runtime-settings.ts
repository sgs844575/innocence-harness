import { isDeepStrictEqual } from "node:util";
import type { PermissionClassifier } from "@innocenceharness/harness-permissions";
import type { RuntimeOptions } from "./runtime-types";
import type { AgentSession } from "./session";
import type { HarnessSettings } from "./settings";

// 仅剔除已知的顶层项。新增执行设置和嵌套的同名字段仍参与会话重建。
const displayOnly = [
  "themeMode", "uiFontSize", "codeFontSize", "codeThemeLight", "codeThemeDark",
  "codeLineNumbers", "codeWordWrap", "terminalFontFamily", "showThinking", "showTodos",
  "groupExploreTools", "groupTerminalCommands", "groupFileChanges", "groupRepeatedTools", "aggregateResponse",
] as const satisfies readonly (keyof HarnessSettings)[];

// 当前模型和权限随运行时更新，实际根目录单独比较，其余由宿主和界面现读或在重启时生效。
const liveIndependent = [
  "profiles", "activeProfileId", "activeModel", "reasoningEffort", "permissionMode", "permissionClassifier",
  "workspaceRoot", "locale", "externalEditorCommand", "externalEditorId", "terminalInheritProfile",
  "showComputerButton", "browserEnabled", "browserIgnoreCertificateErrors", "httpProxy", "proxyBypass", "customCaCert",
  "hardwareAcceleration", "previewUpdates", "autoDownloadUpdates", "taskNotifications", "notificationSound",
  "closeToTray", "keepAwake", "interactionMode", "questionAutoContinue", "autoArchiveTasks", "archiveRetentionDays",
  "onboarded", "telemetryOptIn",
] as const satisfies readonly (keyof HarnessSettings)[];

export function executionSettings(settings: HarnessSettings, live: boolean) {
  const snapshot: Partial<HarnessSettings> = { ...settings, externalEditorCommand: settings.externalEditorCommand ?? "" };
  for (const key of displayOnly) delete snapshot[key];
  if (live) for (const key of liveIndependent) delete snapshot[key];
  return snapshot;
}

/** 兼容首次归一化后字段顺序不同及缺省字段显式变为 undefined 的情况。 */
export function sameSettings(previous: string, current: string): boolean {
  return previous === current || isDeepStrictEqual(JSON.parse(previous), JSON.parse(current));
}

export function usesLiveSettings(options: RuntimeOptions, session: AgentSession) {
  return options.liveSettings === true && session.liveSettings;
}

/** 只在内存里比较当前有效的模型及其凭据，不把凭据序列化成配置键。 */
function classifierInput(settings: HarnessSettings) {
  const profiles = settings.profiles.filter((profile) => profile.id === settings.activeProfileId);
  const profile = profiles.length === 1 ? profiles[0] : undefined;
  if (!profile?.enabled) return;
  const matches = profile.models.filter((model) => model.id === settings.activeModel);
  if (matches.length !== 1) return;
  const { id, name, kind, apiFormat, baseURL, apiKey, apiKeyRef } = profile;
  const model = Object.fromEntries(Object.entries(matches[0]!).filter(([, value]) => value !== undefined));
  return { id, name, kind, apiFormat, baseURL, apiKey, apiKeyRef, model, reasoningEffort: settings.reasoningEffort ?? "" };
}

export function syncMode(session: AgentSession, current: HarnessSettings): void {
  // 引擎每次设置档位都会复位计划。模型或预检变化不能撤回已批准的计划。
  if (session.permission.getMode() !== current.permissionMode) session.setPermissionMode(current.permissionMode);
}

export function permissionSettingsChanged(previous: HarnessSettings, current: HarnessSettings): boolean {
  return previous.permissionMode !== current.permissionMode ||
    (previous.permissionClassifier === true) !== (current.permissionClassifier === true) ||
    (current.permissionClassifier === true && !isDeepStrictEqual(classifierInput(previous), classifierInput(current)));
}

/** 设置已提交或会话首次可用时更新。每条路由拥有独立的分类结果缓存。 */
export function syncPermissions(
  session: AgentSession,
  options: RuntimeOptions,
  current: HarnessSettings,
  previous?: HarnessSettings,
): void {
  syncMode(session, current);
  if (!options.permissionClassifierFor) return;
  const enabled = current.permissionClassifier === true;
  const wasEnabled = previous?.permissionClassifier === true;
  if (!enabled && !wasEnabled) return;
  const input = enabled ? classifierInput(current) : undefined;
  if (enabled && wasEnabled && isDeepStrictEqual(input, classifierInput(previous))) return;
  let classifier: PermissionClassifier | undefined;
  try {
    const next = options.permissionClassifierFor(current);
    if (input) classifier = next;
  } catch {
    // 工厂异常时撤下旧分类器，回到人工询问；异常原文可能含凭据。
  }
  session.permission.setClassifier(classifier);
}

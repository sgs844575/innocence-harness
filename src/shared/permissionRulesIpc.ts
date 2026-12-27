import type { ChatPermissionEvent, PermissionChoice } from "./ipc";

export const permissionRuleChannels = {
  chatPermissionSettled: "chat:permission-settled",
  chatPendingPermissions: "chat:pending-permissions",
  permissionRulePreview: "permission:rule-preview",
  permissionRulesList: "permission:rules-list",
  permissionRuleRevoke: "permission:rule-revoke",
} as const;

export interface PermissionOrigin {
  kind: "main" | "subagent" | "teammate" | "background";
  childId?: string;
  routeId?: string;
  taskId?: string;
}

/** 仅在实时询问和工具结果中传递，与用户的最终决定分开。 */
export type PermissionPrecheck =
  | { decision: "allow" | "deny"; reason: string; cached?: boolean }
  | { decision: "ask"; fallback: "undecided" | "timeout" | "error"; reason?: string };

export type PermissionRuleKind = "allow" | "deny";
export type PermissionRuleErrorCode =
  | "noWorkspace" | "planKind" | "ambiguous" | "configInvalid" | "readFailed"
  | "writeFailed" | "stale" | "expired" | "invalid";
export type PermissionFailure = { ok: false; reasonCode: PermissionRuleErrorCode };
export type PermissionResult = { ok: true } | PermissionFailure;
export interface PermissionResponseOptions {
  note?: string;
  save?: { token: string };
}

export interface PermissionRuleEntry {
  kind: PermissionRuleKind;
  spec: string;
  token: string;
}

interface PermissionProject {
  project: string;
  file: string;
}

export type PermissionRulePreview =
  | (PermissionProject & PermissionRuleEntry & { ok: true; path: string })
  | PermissionFailure;
export type PermissionRuleList =
  | (PermissionProject & { ok: true; rules: PermissionRuleEntry[] })
  | PermissionFailure;
export interface ChatPermissionSettledEvent {
  sessionId: string;
  requestId: string;
}

export interface PermissionRulesApi {
  onChatPermissionSettled(cb: (event: ChatPermissionSettledEvent) => void): () => void;
  chatPendingPermissions(sessionId: string): Promise<ChatPermissionEvent[]>;
  previewPermissionRule(requestId: string, kind: PermissionRuleKind): Promise<PermissionRulePreview>;
  listPermissionRules(sessionId: string): Promise<PermissionRuleList>;
  revokePermissionRule(sessionId: string, token: string): Promise<PermissionResult>;
}

/** 只接受用户选择与预览凭据。写入的配置位置和规则原文由主进程持有。 */
export function isPermissionResponseOptions(
  choice: PermissionChoice,
  value: unknown,
): value is PermissionResponseOptions | undefined {
  if (value === undefined) return true;
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  if (Object.keys(value).some((key) => key !== "save" && key !== "note")) return false;
  const { note, save } = value as PermissionResponseOptions;
  if (note !== undefined && (choice !== "deny" || typeof note !== "string")) return false;
  if (save === undefined) return true;
  return choice !== "allowSession" && !!save && typeof save === "object" && !Array.isArray(save)
    && Object.keys(save).length === 1 && typeof save.token === "string" && save.token.length > 0;
}

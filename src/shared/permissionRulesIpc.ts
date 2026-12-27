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

/** 实时回执只透传已知字段，不复制权限请求、原始错误或拒绝附注。 */
export function normalizePermissionPrecheck(value: unknown): PermissionPrecheck | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const candidate = value as { decision?: unknown; reason?: unknown; cached?: unknown; fallback?: unknown };
  if (candidate.decision === "allow" || candidate.decision === "deny") {
    if (typeof candidate.reason !== "string") return undefined;
    if (candidate.cached !== undefined && typeof candidate.cached !== "boolean") return undefined;
    return {
      decision: candidate.decision,
      reason: candidate.reason,
      ...(candidate.cached === true ? { cached: true } : {}),
    };
  }
  if (candidate.decision === "ask") {
    if (candidate.fallback !== "undecided" && candidate.fallback !== "timeout" && candidate.fallback !== "error") return undefined;
    if (candidate.reason !== undefined && typeof candidate.reason !== "string") return undefined;
    return {
      decision: "ask",
      fallback: candidate.fallback,
      ...(candidate.reason !== undefined ? { reason: candidate.reason } : {}),
    };
  }
  return undefined;
}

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

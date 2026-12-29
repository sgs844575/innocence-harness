import type { PendingRecoveryRef } from "./pendingRecoveryIpc";

export type ApprovalOrigin = "main" | "task" | "subagent" | "background" | "teammate" | "automation" | "unknown";
export type ApprovalBlock = "unsupported" | "origin" | "expired" | "uncertain" | "workspace" |
  "active" | "conflict" | "denied" | "unavailable" | "stale" | "failed";

export interface PendingApprovalView extends PendingRecoveryRef {
  kind: "approval";
  source: ApprovalOrigin;
  tool: "Edit" | "Write" | "Read" | "other";
  createdAt: number;
  order: number;
  workspaceRoot: string;
  path?: string;
  change?: "create" | "replace" | "edit";
  reason?: ApprovalBlock;
}

export interface ApprovalChange {
  oldStart: number;
  newStart: number;
  before: string;
  after: string;
}

/** 原始参数和可执行字节始终由宿主持有。展示的文本不能提交为写入请求。 */
export type ApprovalCommand = PendingRecoveryRef & (
  | { action: "review" | "remove" | "reject" }
  | { action: "cancel" | "deny" | "approve"; ticket: string }
);

export type ApprovalResult =
  | { ok: true; action: "review"; ticket: string; changes: ApprovalChange[] }
  | { ok: true; action: "applied" | "denied" | "removed" | "cancelled" }
  | { ok: false; reason: ApprovalBlock };

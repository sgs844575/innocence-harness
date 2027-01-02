/** 宿主持有原始附件和路由身份。客户端仅可引用本次查询的版本。 */
export interface PendingRecoveryRef {
  sessionId: string;
  id: string;
  version: string;
}

export type PendingInputReason =
  | "missing" | "unsupported" | "active" | "task" | "uncertain" | "expired"
  | "workspace" | "route" | "unavailable";

export interface PendingInputView extends PendingRecoveryRef {
  kind: "queue" | "steer";
  createdAt: number;
  order?: number;
  workspaceRoot: string;
  source: "main" | "task" | "background";
  text: string;
  attachments: { name: string; byteLength: number; pages?: number[] }[];
  /** 无阻止原因时才提供单次发送。 */
  reason?: PendingInputReason;
}

export type PendingRecoveryList =
  | { ok: true; items: PendingInputView[]; approvals?: import("./pendingApprovalIpc").PendingApprovalView[] }
  | { ok: false; reason: "unavailable" };

export type PendingRecoveryCommand = PendingRecoveryRef & { action: "send" | "discard" };

export type PendingRecoveryResult =
  | { ok: true; action: "sent" | "discarded" }
  | { ok: false; reason: PendingInputReason | "stale" | "failed" };

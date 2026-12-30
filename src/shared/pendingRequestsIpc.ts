/** 聚合清单只携带原卡定位所需的信息。答复沿用原会话端口。 */
export type PendingRequestKind = "permission" | "question" | "authorization";
export interface PendingRequestRef {
  sessionId: string;
  requestId: string;
  kind: PendingRequestKind;
  serial: number;
}
export interface PendingRequestItem extends PendingRequestRef {
  title: string;
  project?: string;
  connectionId?: string;
  connectionCreatedAt?: number;
  service?: string;
  serviceOrigin?: import("./extensionConnectionsIpc").ServiceOrigin;
  source: "main" | "task" | "background" | "subagent" | "teammate" | "unknown";
  surface: "chat" | "aux";
  routeId?: string;
  taskId?: string;
  childId?: string;
  archived: boolean;
}
export interface PendingRequestSnapshot { revision: number; items: PendingRequestItem[] }
export type PendingRequestLocation = { ok: true; revision: number; item: PendingRequestItem } |
  { ok: false; reason: "expired" | "archived" | "unavailable" };
export interface PendingRequestsApi {
  listPendingRequests(): Promise<PendingRequestSnapshot>;
  onPendingRequestsChanged(listener: (revision: number) => void): () => void;
  locatePendingRequest(ref: PendingRequestRef): Promise<PendingRequestLocation>;
}

export const pendingRequestChannels = {
  listPendingRequests: "pending-requests:list",
  locatePendingRequest: "pending-requests:locate",
  pendingRequestsChanged: "pending-requests:changed",
} as const;

export function samePendingRequest(a: PendingRequestRef, b: PendingRequestRef): boolean {
  return a.serial === b.serial && a.sessionId === b.sessionId && a.requestId === b.requestId && a.kind === b.kind;
}

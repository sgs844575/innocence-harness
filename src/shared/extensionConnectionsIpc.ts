import type { ConnectionReason, ConnectionState, ConnectionTransport } from "@innocenceharness/plugin-mcp/connections";
import type { PendingRequestRef } from "./pendingRequestsIpc";

export const connectionChannels = {
  listConnections: "connections:list",
  retryConnection: "connections:retry",
  connectionWorkspace: "connections:workspace",
  connectionsChanged: "connections:changed",
} as const;

export interface ConnectionSessionRef {
  sessionId: string;
  createdAt: number;
}

export interface ConnectionSession extends ConnectionSessionRef {
  title: string;
  project?: string;
}

export interface ConnectionTarget extends ConnectionSessionRef {
  connectionId: string;
}

export interface ConnectionRetry extends ConnectionTarget {
  version: number;
}

export interface ConnectionRow {
  connectionId: string;
  version: number;
  name: string;
  source: "user" | "project" | "group" | "plugin" | "unknown";
  plugin?: string;
  group?: string;
  routeId?: string;
  transport: ConnectionTransport;
  state: ConnectionState;
  reason: ConnectionReason;
  attempts: number;
  nextRetryAt?: number;
  tools?: number;
  users: number;
  changedAt: number;
  canRetry: boolean;
  recent: { at: number; reason: ConnectionReason }[];
  /** 只能跳回实际会话的原卡。 */
  requests: PendingRequestRef[];
}

export type ServiceOrigin = Pick<ConnectionRow, "source" | "plugin" | "group" | "routeId">;

export interface ConnectionsSnapshot {
  revision: number;
  sessions: ConnectionSession[];
  selected: ConnectionSession | null;
  expired: boolean;
  rows: ConnectionRow[];
}

export interface ExtensionConnectionsApi {
  listConnections(target: ConnectionSessionRef | string | null, current?: ConnectionSessionRef): Promise<ConnectionsSnapshot>;
  connectionWorkspace?(target: ConnectionTarget): Promise<string | null>;
  retryConnection(request: ConnectionRetry): Promise<{ ok: boolean }>;
  onConnectionsChanged(callback: (revision: number) => void): () => void;
}

/** 首次打开默认配置页。从原卡返回时才显式带入连接目标。 */
export interface ConnectionPanelProps {
  connectionsApi?: ExtensionConnectionsApi;
  connectionSessionId?: string | null;
  connectionTarget?: ConnectionTarget;
  onConnectionRequest?: (target: ConnectionTarget, request: PendingRequestRef) => void;
}

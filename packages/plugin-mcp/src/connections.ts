import type { ExecutionScope } from "@innocenceharness/harness-tools";
import type { ServerAuthorizationConfig } from "@innocenceharness/harness-auth/config";

export type ConnectionTransport = "stdio" | "http" | "sse" | "ws";
export type ConnectionState = "off" | "idle" | "working" | "on" | "auth" | "backoff" | "failure";
export type ConnectionReason =
  | "firstTry" | "checking" | "ready" | "empty" | "disabled" | "restricted" | "invalid" | "stale"
  | "authorizing" | "unauthorized" | "disconnected" | "timeout" | "protocol" | "unavailable"
  | "manual" | "automatic" | "exhausted" | "retired" | "unsafe" | "unsupported" | "ambiguous" | "conflict" | "capacity";

export interface ConnectionUpdate {
  state: ConnectionState;
  reason: ConnectionReason;
  attempts: number;
  nextRetryAt?: number;
  tools?: number;
  /** 正在订阅的不同会话数量，不能包含其他用户信息。 */
  users: number;
  canRetry: boolean;
}

export interface InputChoice {
  key: string;
  question: string;
  options: { label: string; value: boolean | string }[];
}
export interface ConnectionForm {
  purpose: string;
  fields: InputChoice[];
}

export type ConnectionReply =
  | { action: "accept"; content: Record<string, boolean | string> }
  | { action: "decline" | "cancel" };

export type ConnectionFailureKind = "unauthorized" | "invalid" | "unavailable" | "timeout" | "protocol" | "disconnected";
export type RejectedInput = "unsafe" | "unsupported" | "ambiguous";

/** 一次物理传输的事件。失效后不得将请求或回执交给新连接。 */
export interface TransportEvents {
  /** 启动准备可能跨越配置或目录变化，交付启动数据前须再核对本代订阅。 */
  current?(): Promise<boolean>;
  closed(reason: ConnectionFailureKind): void;
  toolsChanged(): void;
  elicit?(form: ConnectionForm, signal: AbortSignal): Promise<ConnectionReply>;
  rejected?(reason: RejectedInput): void;
}

export interface ExtensionClient {
  start(): Promise<void>;
  request<T>(method: string, params?: unknown, options?: { signal?: AbortSignal }): Promise<T>;
  notify(method: string, params?: unknown): void;
  readonly isExited: boolean;
  dispose(): Promise<void>;
  stop(): void;
}

export type McpAuthorizationOutcome =
  | { status: "authorized"; headers: Record<string, string> }
  | { status: "none" }
  | { status: "declined"; reason: string }
  | { status: "failed"; reason: string };

export interface ConnectionControl {
  /** 只发起单次连接尝试，绝不重发工具调用。 */
  retry(stillOwner?: () => boolean): boolean | Promise<boolean>;
  invalidate(): void | Promise<void>;
}

/** 每份订阅独有。身份和活动卡的归属在这里核实，不交给共享客户端推测。 */
export interface ConnectionBinding {
  readonly partition: string;
  current(): boolean | Promise<boolean>;
  publish(update: ConnectionUpdate): void;
  authorize?(server: { name: string; url: string; oauth?: ServerAuthorizationConfig }, signal: AbortSignal): Promise<McpAuthorizationOutcome>;
  elicit?(form: ConnectionForm, scope: ExecutionScope, signal: AbortSignal): Promise<ConnectionReply>;
  close(): void;
}

export interface ConnectionPoolOwner { dispose(): Promise<void> }

export interface ConnectionScope {
  /** 不含路由的会话身份，仅用于统计不同使用者。 */
  member: string;
  workspaceRoot: string;
  /** 每次实际工具调用及反向请求都须核实本会话、路由和任务归属。 */
  ownsInvocation(scope: ExecutionScope): boolean;
  /** 仅组装时可用。用户停止首轮后不可将此信号用于后续轮次。 */
  buildSignal?: AbortSignal;
  getPool<T extends ConnectionPoolOwner>(create: () => T): T;
  bind(name: string, transport: ConnectionTransport, control: ConnectionControl): ConnectionBinding;
}

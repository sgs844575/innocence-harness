import type { PermissionPrecheck } from "./classifier";

/** full = 完全访问：连项目 deny 规则也跳过，一切自动放行（对应 UI 的橙色盾牌档）。 */
export type PermissionMode = "auto" | "ask" | "plan" | "full";

export type PermissionDecision = "allow" | "deny" | "ask";
/** "skip" = this rule has no opinion. */
export type RuleVote = PermissionDecision | "skip";

export type AskResponse = "allow" | "allowSession" | "deny";

/** Optional human decision payload; legacy string answers remain valid. */
export interface AskDecision {
  response: AskResponse;
  /** Private feedback for this denied tool result; never persisted in audit/events. */
  note?: string;
}

/** Actual initiator of a permission request, assigned by the runtime. */
export interface PermissionOrigin {
  kind: "main" | "subagent" | "teammate" | "background";
  childId?: string;
  routeId?: string;
  taskId?: string;
}

/**
 * Canonical resource a tool wants to act on. `action`/`kind` are free-form
 * lowercase words (write/path, execute/command, call/mcp, spawn/agent,
 * navigate/url, read/path …); `scope` is the canonical, persistence-safe
 * identifier of the exact resource (workspace-relative path, program word,
 * server/tool pair, agent type, URL …). Everything in a PermissionResource
 * is persisted in history, events, permission asks, audit and transcripts.
 * `kind: "plan"` is reserved for plan submissions: they always ask in plan
 * mode, and no mode reads or writes session grants for them. Any tool
 * declaring this kind, including user-installed plugins and MCP tools,
 * inherits those rules.
 */
export interface PermissionResource {
  action: string;
  kind: string;
  scope: string;
  /** 根内只读链接同时约束实际工作区相对路径。不存在链接时保持原授权键。 */
  resolvedScope?: string;
}

/**
 * What the permission engine resolves. `args` is the tool's complete
 * persisted copy.
 */
export interface PermissionRequest {
  toolName: string;
  resource: PermissionResource;
  args: Record<string, unknown>;
  /** Tool-call correlation id supplied by the loop; never a policy input. */
  toolCallId?: string;
  /** 工具调用的执行作用域标识，仅供权限询问和回执关联。 */
  invocationId?: string;
  /** Transient precheck metadata, copied only onto the escalation request. */
  precheck?: PermissionPrecheck;
  /** Present only when the runtime knows the actual initiator. */
  origin?: PermissionOrigin;
}

/**
 * Coarse side-effect class of a tool, for audit records and UI hints.
 * "delegated": the effects happen inside a child agent session that audits
 * them itself — the parent must not double-count them (P1 plugin-task).
 */
export type ToolSideEffect =
  | "none"
  | "paths"
  | "process"
  | "network"
  | "delegated"
  | "unknown";

/** What the permission engine is asked about (rules match persisted args). */
export interface ToolCallInfo {
  toolName: string;
  args: Record<string, unknown>;
}

export interface PolicyRule {
  name: string;
  match(call: ToolCallInfo): RuleVote;
  /** Explicit provenance; absent means unknown and must not be inferred. */
  source?: "plugin" | "project";
}

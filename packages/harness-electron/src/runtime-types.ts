// Runtime TYPES and shared constants: the hooks, contexts and option
// surfaces of the harness runtime (split from runtime.ts by responsibility —
// see route-cache.ts for the cache mechanics, turn-persistence.ts and
// runtime-events.ts for the remaining collaborators).
import type {
  AskDecision,
  AskResponse,
  PermissionClassifier,
  PermissionOrigin,
  PermissionRequest,
  PermissionResolution,
} from "@innocenceharness/harness-permissions";
import type { Message, ToolCallPart, ToolResultPart } from "@innocenceharness/harness-session";
import type { AttachmentResolver, TraceAdapter } from "@innocenceharness/harness-ai-runtime";
import type { Provider, TurnCompletion } from "@innocenceharness/harness-providers";
import type { ProjectTraits } from "@innocenceharness/harness-system-prompt";
import type { ExecutionScope, Tool } from "@innocenceharness/harness-tools";
import type { SubagentLifecycleEvent } from "@innocenceharness/harness-agent";
import type { CacheUsage } from "@innocenceharness/harness-context-meter";
import type { MeteredSnapshot } from "./context-usage";
import type { AgentSession, RunSummary } from "./session";
import type { SessionPlugin } from "./registry";
import type { SessionSpineSuite } from "./session-spine";
import type { Context } from "@innocenceharness/kernel";
import type { Route } from "@innocenceharness/task-core";
import type { HarnessSettings, InteractionMode } from "./settings";

/** Route id plain chat turns run on; the transcript codec maps v2 rows here. */
export const DEFAULT_ROUTE_ID = "main";

export type {
  AskDecision,
  AskResponse,
  PermissionOrigin,
} from "@innocenceharness/harness-permissions";

/**
 * What a send() call did with the request, reported through
 * RuntimeSendRequest.onDisposition:
 * - "started": the turn started immediately (the route was idle), or a
 *   parked queued send left the FIFO and its turn began;
 * - "queued": the route was busy — the request parked in the per-route FIFO
 *   and starts automatically when the current run settles (also reported
 *   when a parked steer input is upgraded to a queued follow-up at settle);
 * - "steered": the route was busy in steer mode — the message parked in the
 *   running loop's mailbox for mid-run injection and no separate turn will
 *   carry this messageId unless it is later upgraded to "queued".
 */
export type RuntimeSendDisposition = "started" | "queued" | "steered";

export interface PermissionAsk {
  requestId: string;
  /** The complete persisted permission request. */
  call: PermissionRequest;
  /** Effective workspace root of the route or child that issued the call. */
  workspaceRoot?: string;
  /** Actual initiator; mirrors call.origin when the runtime knows it. */
  origin?: PermissionOrigin;
  /** Live cancellation signal; never serialized into events or audit records. */
  signal?: AbortSignal;
}

/** 权限回执保留模型给出的 id，不携带用户拒绝附注。 */
export interface RuntimePermissionEvent {
  type: "permission";
  id: string;
  /** 与同次工具调用、人工询问和结果精确关联，旧事件可缺省。 */
  invocationId?: string;
  toolName: string;
  origin?: PermissionOrigin;
  resolution: Pick<PermissionResolution, "via" | "decision" | "source" | "precheck">;
}

/** 调用和结果分开发送，使用 invocationId 配对。模型给出的编号可能重复。 */
export type LiveToolPart = ToolCallPart | (ToolResultPart & { durationMs: number });

/** Hooks the host implements to bridge UI, storage and dialogs. */
export interface RuntimeHooks {
  /** Text delta for the streaming assistant message. */
  onDelta(sessionId: string, messageId: string, delta: string): void;
  /** 逐条转发结构化工具事件。 */
  onTool(sessionId: string, messageId: string, part: LiveToolPart): void;
  /** Thinking deltas (the session spine does not emit these yet; the channel is ready). */
  onThinking(sessionId: string, messageId: string, delta: string): void;
  /** Completion metadata shared with transcript persistence and the done event. */
  onCompleted(sessionId: string, messageId: string, completion: TurnCompletion): void;
  onError(sessionId: string, messageId: string, error: string): void;
  /** Optional host-neutral child-agent lifecycle sink. */
  onSubagentLifecycle?(event: SubagentLifecycleEvent, canCancel?: boolean): void;
  /** 主路由上下文计量快照（已富化：会话级缓存累计 + contextWindow）。 */
  onContextUsage?(sessionId: string, snapshot: MeteredSnapshot): void;
  /** Ask the user about a tool call; resolves with their choice. */
  askPermission(sessionId: string, messageId: string, ask: PermissionAsk): Promise<AskResponse | AskDecision>;
  /** Permission receipt for one tool call; excludes reason text and private notes. */
  onPermission?(sessionId: string, messageId: string, event: RuntimePermissionEvent): void;
  log(level: "info" | "warn" | "error", msg: string, data?: unknown): void;
}

/**
 * Late-bound view over the session's registered tools. Plugins are composed
 * BEFORE the AgentSession exists, so a host plugin that needs tool metadata
 * at execution time (e.g. the task capture middleware's lookupTool) receives
 * this index in its factory context; the runtime adopts the session's
 * registry right after the build, always before the first tool invocation.
 */
export interface SessionToolIndex {
  get(toolName: string): Tool | undefined;
}

/** Builds a SessionToolIndex that adopts a session's registry after the build. */
export function createSessionToolIndex(): SessionToolIndex & {
  adopt(tools: ReadonlyMap<string, Tool>): void;
} {
  let adopted: ReadonlyMap<string, Tool> | undefined;
  return {
    get: (toolName) => adopted?.get(toolName),
    adopt(tools) {
      adopted = tools;
    },
  };
}

/**
 * Everything the host composition root needs to assemble one session's
 * plugin set. The runtime owns no concrete plugin — hosts (Electron glue,
 * CLI, tests) decide which capabilities each session gets.
 */
export interface PluginFactoryContext {
  /** 当前路由已有自身输入。仅带继承历史的新分叉尚未提交自己的首轮。 */
  continuation?: boolean;
  /** Host-level chat session id (the route key's session part). */
  sessionId: string;
  /** Route the session serves (normalized; plain chat turns use "main"). */
  routeId: string;
  /** Task identity when the route belongs to a task; undefined for plain chat. */
  taskId?: string;
  /** Id of the message/turn that triggered this session build. */
  messageId: string;
  /** 只读当前实例的实际异步轮次，组装或退出时不回退到上一轮。 */
  currentMessageId?: () => string | undefined;
  /** 仅检查本次装配持有的资源。返回 false 时在下一次独立发送前重建该路由。 */
  onReuse?(check: (origin: PermissionOrigin) => boolean | Promise<boolean>): void;
  /** 仅在组装阶段发起交互时使用。工具调用始终使用自己的取消信号。 */
  buildSignal?: AbortSignal;
  origin?: PermissionOrigin;
  /** Settings value this session is built under (settings() at build time). */
  settings: HarnessSettings;
  /** Resolved workspace root (never empty; falls back to process.cwd()). */
  workspaceRoot: string;
  /**
   * Correlation scope for the session bootstrap: a fresh invocation id
   * stamped with the chat session + route (and task, when present) identity.
   */
  scope: ExecutionScope;
  /** Late-bound tool index; resolves names after the session's build. */
  toolIndex: SessionToolIndex;
}

/** One agent turn: route/task identity plus the user input and host message id. */
export interface RuntimeSendRequest {
  sessionId: string;
  /** 每次实际出队时由本请求建立宿主上下文，队列后继不继承前一个请求的归属。 */
  runInScope?<T>(run: () => Promise<T>): Promise<T>;
  /** Owning task id; "" for plain (non-task) chat turns. */
  taskId: string;
  routeId: string;
  text: string | Message;
  messageId: string;
  /** 仅取消这一次发送。排队时撤回并结清，运行中仅中止本请求的控制器。 */
  signal?: AbortSignal;
  /**
   * Behavior when the target route is already running a turn (host passes the
   * session's settings snapshot value; absent normalizes to "queue"):
   * "queue" parks the request in the per-route FIFO, "steer" parks it in the
   * running loop's mailbox for mid-run injection. A busy route NEVER starts a
   * second concurrent run regardless of mode. If either request has a signal,
   * steer is queued so cancellation never affects another request.
   */
  interactionMode?: InteractionMode;
  /** 有接收记录的输入须先获本次投递权，真实提示或插话落盘后才通知清理。 */
  pendingInput?: {
    claim(target: { kind: "queue" | "steer"; turnId: string; workspaceRoot: string }): Promise<boolean>;
    /** 认领后、真正追加这一条输入前同步复核投递目标与宿主仍然有效。 */
    current?(): boolean;
    stored(): Promise<void>;
  };
  /** Actual initiator; omitted means a normal main-route turn. */
  origin?: PermissionOrigin;
  /**
   * Synchronous disposition notice (see RuntimeSendDisposition): fired before
   * send() first yields for the initial decision, and once more with "queued"
   * when a parked steer input outlives its run and becomes a queued follow-up
   * (the host then needs the assistant placeholder it skipped for "steered").
   */
  onDisposition?: (disposition: RuntimeSendDisposition) => void;
  /** 构建完成后、写入提示前重新核验本次请求的目标。拒绝时不写入也不调用模型。 */
  beforePrompt?: (workspaceRoot: string) => void;
  /** 接收方在写入提示之前被普通停止，投递方可撤销尚未计次的排队记录。 */
  onStoppedBeforePrompt?: () => void;
  /** 在模型事件之前同步发布本轮。配置了转录时必须先写入提示，失败则不执行。 */
  onTurnStart?: () => void;
}

/** Route identity a host needs to resolve a route-scoped workspace root. */
export interface RouteWorkspaceContext {
  sessionId: string;
  routeId: string;
  /** Task identity when the route belongs to a task; undefined for plain chat. */
  taskId?: string;
  messageId: string;
}

/** Host facts that may identify an initiator absent from RuntimeSendRequest. */
export interface PermissionOriginContext {
  sessionId: string;
  routeId: string;
  taskId?: string;
  messageId: string;
  workspaceRoot: string;
}

export interface RuntimeForkRouteInput {
  sessionId: string;
  taskId: string;
  sourceRouteId: string;
  sourceTurnId: string;
  mode: "edit-user" | "retry-assistant";
  editedText?: string;
  routeName: string;
}

/**
 * Kernel scope handle one route session mounts into (the kernel's
 * `createScope` product; structurally satisfied by any such handle). The
 * session's publications shadow the host root's names inside the scope, and
 * session disposal unwinds the scope fiber — host and session can tear the
 * route down from either side.
 */
export interface SessionScope {
  readonly ctx: Context;
  dispose(): Promise<void>;
}

export interface RuntimeOptions {
  /** 仅写入转录副本。指定类型保留给主机回执，不接受提示或工具夹带同名标记。 */
  inputRecord?: {
    type: string;
    receipt(turn: { sessionId: string; routeId: string; turnId: string; taskId: string }, message: Message):
      Record<string, unknown> | undefined;
  };
  /** 普通主路由实际开始执行时建立边界；只提供已获准的副作用调用编号及结果。 */
  runWithTurn?(
    scope: { sessionId: string; routeId: string; turnId: string; workspaceRoot: string; signal: AbortSignal },
    run: (onEffect?: (invocationId: string, succeeded: boolean) => void) => Promise<RunSummary>,
  ): Promise<RunSummary>;
  /** Host capability configuration revision; applied at the next idle turn. */
  configurationKey?: () => string;
  /** 宿主显式采用按步解析的提供方，并在设置持久化后同步通知运行时。 */
  liveSettings?: boolean;
  settings(): HarnessSettings;
  hooks: RuntimeHooks;
  /** Host composition root: supplies the plugin set for each agent session
   *  (legacy HarnessPlugins and kernel-native plugins alike). */
  pluginsForSession(context: PluginFactoryContext): Promise<SessionPlugin[]> | SessionPlugin[];
  /**
   * Route-scoped workspace root (a task's worktree, a session-bound project
   * root...): consulted before every reuse or build,
   * so a task route's tools, permission scopes and change captures all act
   * on the task's effective workspace instead of settings.workspaceRoot.
   * An absent hook, undefined or an empty result falls back to the settings
   * root — settings.workspaceRoot is never the sole task root.
   */
  workspaceRootFor?(
    context: RouteWorkspaceContext,
  ): string | undefined | Promise<string | undefined>;
  /**
   * S2a 工作树会话判定钩子：与 workspaceRootFor 同上下文、在其后调用；
   * true 时该会话（及其派生子代理）获得隔离纪律片段。缺省/undefined =
   * 非工作树会话。
   */
  isolatedWorktreeFor?(context: RouteWorkspaceContext): boolean | Promise<boolean>;
  /**
   * Fallback initiator for a send without an explicit origin. The default is
   * the main route with the actual route/task identity; hosts may identify
   * background or teammate turns from facts not present on RuntimeSendRequest.
   */
  permissionOriginFor?(
    context: PermissionOriginContext,
  ): PermissionOrigin | undefined | Promise<PermissionOrigin | undefined>;
  /**
   * Host port that detects project traits for the session's effective
   * workspace root (package manager, language, framework...): the result feeds
   * the conditional system-prompt fragments. Consulted once per session build;
   * an absent hook or an undefined result = empty traits (fragments with
   * `when` conditions stay inert). Read failures degrade inside the hook.
   */
  projectTraitsFor?: (workspaceRoot: string) => Promise<ProjectTraits> | ProjectTraits;
  /** Host port that owns Git/task storage orchestration for route creation. */
  forkRoute?(input: RuntimeForkRouteInput): Promise<Route & { prompt: string }>;
  /** Directory for JSONL session transcripts; omitted = no persistence. */
  persistDir?: string;
  /**
   * Host-owned transcript file placement (wins over the flat persistDir
   * layout): resolves a session's main or route transcript file — the host
   * keeps the date-partitioned sessions tree, so only it can map a session id
   * onto its file. Returning null skips that file's persistence.
   */
  transcriptFileFor?: (sessionId: string, routeId: string) => string | null;
  /** 主路由首次计量时恢复完整快照，兼容只提供旧缓存数字的宿主。 */
  contextUsageBaseFor?(sessionId: string): MeteredSnapshot | CacheUsage | undefined;
  /**
   * Ask-boundary classifier factory (S3 权限分类器): consulted on session
   * build and when live classifier settings change. Returning a
   * classifier arms the engine's pre-ask evaluation round; undefined keeps
   * the unchanged behavior (every boundary ask goes straight to the human).
   */
  permissionClassifierFor?: (
    settings: HarnessSettings,
  ) => PermissionClassifier | undefined;
  /** Optional allow-listed observability port owned by the host composition root. */
  telemetry?: TraceAdapter;
  /**
   * 附件解析器（宿主注入，透传 AgentSessionOptions → 循环 → 模型映射）：
   * 模型调用前把附件 part 的 ContentRef 解析为 SDK 内容片段。文本表示恒可
   * 送；图像表示仅视觉模型（宿主做能力门控并给替代说明文本）。
   */
  resolveAttachment?: AttachmentResolver;
  /**
   * Kernel scope factory for route sessions: called once per session BUILD
   * (cache hits reuse the existing session and never call it), and each call
   * must produce a FRESH scope below the host's root — the session mounts
   * into it (AgentSessionOptions.scope) and unwinds it on dispose. Omitted =
   * every session keeps its own self-contained kernel root (pre-existing
   * behavior, and what every test that predates route scopes exercises).
   */
  sessionScope?: () => SessionScope | Promise<SessionScope>;
  /**
   * Spine suite factory for route sessions: production and ordinary runtime
   * composition roots must provide this factory for every session build. The
   * returned suite is injected into AgentSession.create so the session mounts
   * the SAME spine module identities the host loaded from its distribution tree
   * (boot root, session scopes and disk-loaded capability plugins stay
   * single-sourced). Tests may provide staticSpineSuite() through an explicit
   * test composition root or helper; omission is not a production fallback.
   */
  sessionSpine?: () => SessionSpineSuite | Promise<SessionSpineSuite>;
  /**
   * Replaces the composition-layer provider plugin (test seam): the returned
   * instance is wrapped as a provider plugin and enters the providers
   * registry like every other session provider.
   */
  providerFactory?: (settings: HarnessSettings) => Provider;
  /**
   * Wraps the AgentSession construction (test seam): receives the factory
   * context plus the deferred default build, and must produce the session
   * that enters the route cache.
   */
  agentFactory?: (
    context: PluginFactoryContext,
    create: () => Promise<AgentSession>,
  ) => Promise<AgentSession>;
}

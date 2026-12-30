// Harness runtime: owns one AgentSession per chat-session ROUTE
// (see route-cache.ts for the cache mechanics),
// rebuilds a route's session when execution settings change, and translates harness
// events into the host's streaming UI hooks. Types live in runtime-types.ts,
// transcript persistence in turn-persistence.ts.
import { addAbortListener } from "node:events";
import type { TurnCompletion } from "@innocenceharness/harness-providers";
import type { Route } from "@innocenceharness/task-core";
import type { PermissionOrigin, PolicyRule } from "@innocenceharness/harness-permissions";
import type { ContextUsageSnapshot } from "@innocenceharness/harness-context-meter";
import { RuntimeSendQueue } from "./runtime-send-queue";
import { AgentSession } from "./session";
import { createTurnWrites } from "./runtime-turn-writes";
import { runAtTurnBoundary } from "./runtime-turn-boundary";
import { forwardHarnessEvent } from "./runtime-events";
import { RouteSessionCache, routeCacheKey, routeKeyPrefix, sessionDisposedError } from "./route-cache";
import { buildSession, hasRouteHistory, type RouteBuildContext } from "./runtime-session";
import { PermissionAttribution } from "./permission-attribution";
import { permissionSettingsChanged, syncPermissions, usesLiveSettings } from "./runtime-settings";
import type { HarnessSettings } from "./settings";
import {
  DEFAULT_ROUTE_ID,
  type RuntimeForkRouteInput,
  type RuntimeOptions,
  type RuntimeSendRequest,
} from "./runtime-types";

export * from "./runtime-types";
export {
  IN_FLIGHT_BUILD_DISPOSE_TIMEOUT_MS,
  routeCacheKey,
} from "./route-cache";

let seq = 0;
const nextId = (prefix: string) => `${prefix}_${Date.now().toString(36)}_${(seq++).toString(36)}`;

/**
 * Owns one AgentSession per chat-session route, rebuilt when execution settings
 * change, and translates harness events into the host's streaming UI hooks.
 */
export class HarnessRuntime {
  private readonly options: RuntimeOptions;
  private readonly cache: RouteSessionCache;
  private readonly buildContexts = new Map<string, RouteBuildContext>();
  private readonly attribution = new PermissionAttribution();
  /** 只追踪已启动落盘的回合，构建中的会话仍由缓存的有界释放机制管理。 */
  private readonly turnWrites = new Map<string, ReturnType<typeof createTurnWrites>>();
  private readonly closing = new Set<{ sessionId?: string; routeId?: string }>();
  private readonly retiring = new Set<AgentSession>();
  private readonly sends = new RuntimeSendQueue((key, request, message) =>
    this.turnWrites.get(key)?.steer(request, message) ?? Promise.resolve(false));
  private readonly cancellable = new Set<string>();
  /** 会话级上下文计量缓存累计（事件内 cache 是步级值，这里折叠成会话级）。 */
  private readonly contextUsageCache = new Map<string, { inputTokens: number; cachedInputTokens: number }>();

  constructor(options: RuntimeOptions) {
    this.options = options;
    this.cache = new RouteSessionCache({
      build: (key) => buildSession({
        options: this.options,
        cache: this.cache,
        buildContexts: this.buildContexts,
        attribution: this.attribution,
        nextId,
        settleDispose: (disposeKey, session) => this.settleDispose(disposeKey, session),
        pendingInputsFor: (pendingKey) => this.sends.mailboxFor(pendingKey),
      }, key),
      settleDispose: (key, session) => this.settleDispose(key, session),
      log: (level, msg, data) => this.options.hooks.log(level, msg, data),
    });
  }

  private isClosing(key: string): boolean {
    return this.cache.isDisposing(key) || [...this.closing].some(({ sessionId, routeId }) =>
      sessionId === undefined || (routeId === undefined
        ? key.startsWith(routeKeyPrefix(sessionId))
        : key === routeCacheKey(sessionId, routeId)));
  }

  /** 宿主成功提交设置后调用。只更新仍在使用的动态路由，子代理共享父权限引擎。 */
  refreshSettings(previous: HarnessSettings): void {
    if (!this.options.liveSettings) return;
    const current = this.options.settings();
    // 从缓存撤下到释放结束之间，退出钩子仍可能在等旧工作区的审批。
    if (this.retiring.size && permissionSettingsChanged(previous, current)) {
      for (const session of this.retiring) session.permission.retire();
    }
    this.cache.forEachReady((key, session) => {
      if (!this.isClosing(key) && usesLiveSettings(this.options, session)) {
        syncPermissions(session, this.options, current, previous);
      }
    });
  }

  /**
   * Runs one agent turn on the request's route. `messageId` is supplied by
   * the host so the IPC handler can return it synchronously before the turn
   * completes. Task identity (non-empty taskId) is stamped on every tool
   * invocation scope of the run, so task middleware can attribute effects.
   *
   * A send targeting a BUSY route never starts a second concurrent run (a
   * mid-run send once silently corrupted the shared history): queue mode
   * parks the request in the route's FIFO and it auto-starts when the active
   * run settles; steer mode parks it in the running loop's mailbox for
   * mid-run injection, and whatever the run never drained becomes an ordinary
   * queued follow-up at settle. The send() promise of a parked request keeps
   * the standing contract — it resolves only when the request's own turn has
   * settled (the injecting run for a drained steer, the follow-up run for a
   * queued one, immediately with onError when dispose drops it).
   */
  async send(request: RuntimeSendRequest): Promise<void> {
    const { signal } = request;
    if (signal?.aborted) return;
    // 在首次等待或排队前固定接收内容。调用者之后改写原对象不能移除本次认领条件。
    if (request.pendingInput) {
      const pending = request.pendingInput;
      request = {
        ...request, text: structuredClone(request.text),
        pendingInput: {
          claim: pending.claim.bind(pending), stored: pending.stored.bind(pending),
          ...(pending.current && { current: pending.current.bind(pending) }),
        },
      };
    }
    const routeId = request.routeId || DEFAULT_ROUTE_ID;
    const key = routeCacheKey(request.sessionId, routeId);
    // 清空队列后到达的请求也不能排队，释放期间整场会话或单条路由按原范围拒绝。
    if (this.isClosing(key)) {
      this.options.hooks.onError(request.sessionId, request.messageId, sessionDisposedError(key).message);
      return;
    }
    if (this.cache.isRunning(key)) {
      return this.sends.park(key, request, this.cancellable.has(key));
    }
    const controller = new AbortController();
    // 监听只捕获本轮控制器，永远不按路由查找“当前”控制器。
    let cancelWait!: () => void;
    const cancelled = signal && new Promise<undefined>((resolve) => { cancelWait = () => resolve(undefined); });
    const cancellation = signal && addAbortListener(signal, () => {
      controller.abort();
      cancelWait();
    });
    const preflight = signal && request.beforePrompt && !request.pendingInput
      ? addAbortListener(controller.signal, () => {
          cancelWait();
          request.onStoppedBeforePrompt?.();
        }) : undefined;
    if (signal) this.cancellable.add(key);
    let writer: ReturnType<typeof createTurnWrites> | undefined;
    let routeTrace: ReturnType<NonNullable<RuntimeOptions["telemetry"]>["startSessionRoute"]> | undefined;
    this.cache.startRun(key, controller);

    try {
      request.onDisposition?.("started");
      signal?.throwIfAborted();
      if (preflight && controller.signal.aborted) return;
      // 构建仍归路由缓存管理。取消只结束本次等待，不拆掉下一条请求可复用的构建。
      const building = this.agentFor(
        request.sessionId,
        routeId,
        request.taskId,
        request.messageId,
        request.origin,
        request.signal,
        controller.signal,
      );
      const agent = await (cancelled ? Promise.race([building, cancelled]) : building);
      if (!agent || signal?.aborted || (preflight && controller.signal.aborted)) return;
      const resolving = request.origin ?? this.options.permissionOriginFor?.({
        sessionId: request.sessionId,
        routeId,
        taskId: request.taskId || undefined,
        messageId: request.messageId,
        workspaceRoot: agent.workspaceRoot,
      });
      const origin = await (cancelled ? Promise.race([resolving, cancelled]) : resolving) ?? {
        kind: "main" as const,
        routeId,
        ...(request.taskId ? { taskId: request.taskId } : {}),
      };
      // 解析来源期间会话可能已释放，迟到的请求不能重新创建转录。
      signal?.throwIfAborted();
      if (preflight && controller.signal.aborted) return;
      if (this.cache.peek(key)?.session !== agent) throw sessionDisposedError(key);
      const writes = createTurnWrites(this.options, request, routeId, agent.history, {
        workspaceRoot: agent.workspaceRoot, signal: controller.signal,
        current: () => !this.isClosing(key) && this.cache.peek(key)?.session === agent,
      });
      writer = writes;
      this.turnWrites.set(key, writes);
      routeTrace = this.options.telemetry?.startSessionRoute({
        sessionId: request.sessionId,
        ...(request.taskId ? { taskId: request.taskId } : {}),
        routeId,
        messageId: request.messageId,
      });
      let fatalError: string | undefined;
      let doneCompletion: TurnCompletion | undefined;
      signal?.throwIfAborted();
      if (preflight && controller.signal.aborted) return;
      preflight?.[Symbol.dispose]();
      request.beforePrompt?.(agent.workspaceRoot);
      signal?.throwIfAborted();
      const promptWritten = await writes.prompt();
      // 已确认写入的人工输入须结清本轮。清理接收记录期间的停止不能撤回已存的提示。
      const accepted = !!request.pendingInput && promptWritten;
      if (!accepted) signal?.throwIfAborted();
      const requirePrompt = request.pendingInput || (request.onTurnStart && (this.options.persistDir || this.options.transcriptFileFor));
      if (!promptWritten && requirePrompt) {
        throw new Error("Session prompt could not be saved");
      }
      if (this.cache.peek(key)?.session !== agent || (accepted && this.isClosing(key))) throw sessionDisposedError(key);
      const meter = this.buildContexts.get(key)?.meter;
      const unsubscribe = agent.on((event) => {
        if (event.type === "turnStart") writes.capture();
        if (event.type === "compaction") writes.compacted(event.removedMessages);
        if (event.type === "error" && event.fatal) fatalError = event.message;
        if (event.type === "done") doneCompletion = event.completion;
        if (event.type === "toolCall" || event.type === "toolResult") {
          void writes.enqueue().catch(() => {
            // Best-effort snapshots: the final row remains the authority.
          });
        }
        if (event.type === "contextUsage" && routeId === DEFAULT_ROUTE_ID) {
          // 计量仅主路由采纳：富化（会话级缓存累计 + contextWindow）后落盘
          // 并进钩子；事件本身仍按原样走 forwardHarnessEvent。
          const sameModel = meter && meter.modelId === event.snapshot.modelId &&
            (meter.providerId === event.providerId || meter.unambiguous);
          const contextWindow = event.contextWindow ?? (sameModel ? meter.window : undefined);
          const enriched = this.enrichContextUsage(request.sessionId, event.snapshot, contextWindow);
          writes.meter(enriched);
          this.options.hooks.onContextUsage?.(request.sessionId, enriched);
        }
        // 权限回执由专用回调转发，流式订阅跳过以免重复投递。
        if (event.type === "permission") return;
        forwardHarnessEvent(this.options.hooks, request.sessionId, request.messageId, event);
      });
      let summary;
      try {
        request.onTurnStart?.();
        try {
          if (accepted) controller.signal.throwIfAborted();
          const execute = () => this.attribution.run(agent, request.messageId, origin, () =>
            runAtTurnBoundary(this.options.runWithTurn, agent, request, routeId, controller.signal, origin));
          summary = await (request.runInScope ? request.runInScope(execute) : execute());
        } catch (error) {
          // 消息处理器可能在模型循环开始前响应取消。已发布的占位也须收到唯一的终态。
          if ((!accepted && !request.onTurnStart) || !controller.signal.aborted) throw error;
          summary = { completion: { aborted: true, finishReason: "aborted" as const } };
        }
      } finally {
        unsubscribe();
      }
      const completionBase = doneCompletion ?? summary.completion;
      const completion = fatalError
        ? { ...completionBase, finishReason: "error" as const, aborted: false }
        : completionBase;
      if (accepted && completion.aborted) writes.retainAbortedPrompt();
      await writes.enqueue(completion);
      // 终稿写入时仍可能收到取消。保留已执行的历史，宿主按取消处理，避免误报成功。
      const outcome = signal?.aborted ? { ...completion, finishReason: "aborted" as const, aborted: true } : completion;
      routeTrace?.complete(outcome);
      this.options.hooks.onCompleted(request.sessionId, request.messageId, outcome);
      if (fatalError) {
        this.options.hooks.onError(request.sessionId, request.messageId, fatalError);
      }
    } catch (err) {
      routeTrace?.complete({
        finishReason: controller.signal.aborted ? "aborted" : "error",
        aborted: controller.signal.aborted,
      });
      if (signal?.aborted) return;
      const error = err instanceof Error ? err.message : String(err);
      this.options.hooks.onError(
        request.sessionId,
        request.messageId,
        error,
      );
    } finally {
      preflight?.[Symbol.dispose]();
      cancellation?.[Symbol.dispose]();
      if (writer) {
        await writer.finish();
        this.turnWrites.delete(key);
      }
      // 结束和出队保持同步，即使构建失败或取消也不会卡住队列或产生忙闲空档。
      this.cancellable.delete(key);
      this.cache.endRun(key);
      const next = this.sends.next(key);
      if (next) void this.send(next.request).then(next.settle, next.settle);
    }
  }

  /**
   * Enriches one step-level meter snapshot into the session-level face: the
   * event's cache fields are step-local, so they accumulate onto the
   * session's running totals (seeded once from contextUsageBaseFor for
   * restart recovery, else zero-based). Use the request's own window even
   * if the active model changed while the step was in flight.
   */
  private enrichContextUsage(
    sessionId: string,
    snapshot: ContextUsageSnapshot,
    contextWindow?: number,
  ): ContextUsageSnapshot & { contextWindow?: number } {
    const base =
      this.options.contextUsageBaseFor?.(sessionId) ??
      this.contextUsageCache.get(sessionId) ??
      { inputTokens: 0, cachedInputTokens: 0 };
    const acc = this.contextUsageCache.get(sessionId) ?? { ...base };
    acc.inputTokens += snapshot.cache.inputTokens;
    acc.cachedInputTokens += snapshot.cache.cachedInputTokens;
    this.contextUsageCache.set(sessionId, acc);
    // cache 传快照拷贝：钩子/落盘载荷是时点值，不得与内部累计对象别名。
    return { ...snapshot, cache: { ...acc }, ...(contextWindow !== undefined ? { contextWindow } : {}) };
  }

  /** Delegates durable isolated route creation to the host task adapter. */
  async forkRoute(input: RuntimeForkRouteInput): Promise<Route & { prompt: string }> {
    if (!this.options.forkRoute) throw new Error("forkRoute host port is not configured");
    return this.options.forkRoute(input);
  }
  /** Whether one route currently runs a turn (empty routeId = the main
   *  route, like send) — the busy face peer routing refuses fail-fast on
   *  instead of corrupting the session with a second concurrent run. */
  isRouteRunning(sessionId: string, routeId?: string): boolean {
    return this.cache.isRunning(routeCacheKey(sessionId, routeId || DEFAULT_ROUTE_ID));
  }

  /** 只向宿主核对正在询问的主回合。工具调用边界已写入转录才可用于崩溃恢复。 */
  async recordedTool(
    sessionId: string, turnId: string, name: string, matches: (tool: unknown) => boolean,
  ): Promise<boolean> {
    const key = routeCacheKey(sessionId, DEFAULT_ROUTE_ID);
    const writer = this.turnWrites.get(key);
    if (!writer || !await writer.recorded(turnId) || this.turnWrites.get(key) !== writer) return false;
    const tool = this.cache.peek(key)?.session.registry.tools.get(name);
    return !!tool && matches(tool);
  }

  /** 仅获取已加载的同路由策略，不为宿主文件操作新建会话或泄露临时授权。 */
  routePolicyRules(sessionId: string, routeId = DEFAULT_ROUTE_ID): readonly PolicyRule[] {
    return this.cache.peek(routeCacheKey(sessionId, routeId))?.session.registry.policyRules.slice() ?? [];
  }

  /** 汇总所有会话的运行态，包含已切走的任务分支和后台回合。 */
  hasRunningRoutes(): boolean {
    return this.cache.hasRunningRoutes();
  }

  /**
   * Rewinds one route's in-memory history to its first `keptUserTurns` user
   * turns (a turn starts at a user message carrying text — the loop's
   * canonical input shape; tool-result user turns never start a turn). The
   * edit-and-resend flow uses this so the model context drops the replaced
   * turn before the new one runs. A route without a cached session is a no-op
   * (its rebuild seeds from the rewritten transcript); a running route and a
   * kept count at or beyond the live turns both leave the history untouched.
   */
  rewindHistory(sessionId: string, keptUserTurns: number, routeId?: string): void {
    const key = routeCacheKey(sessionId, routeId || DEFAULT_ROUTE_ID);
    if (this.cache.isRunning(key)) {
      throw new Error(`route is running (${key}); rewind refused`);
    }
    const cached = this.cache.peek(key);
    if (!cached) return;
    const history = cached.session.history;
    let turns = 0;
    let cut = history.length;
    for (let index = 0; index < history.length; index += 1) {
      const message = history[index]!;
      // 附件-only 用户轮也是真实轮次（规格 §11）：与转录 logicalTurns 同谓词。
      const startsTurn =
        message.role === "user" &&
        message.parts.some((part) => (part.type === "text" && part.text.length > 0) || part.type === "attachment");
      if (!startsTurn) continue;
      if (turns >= keptUserTurns) {
        cut = index;
        break;
      }
      turns += 1;
    }
    history.length = cut;
    if (this.options.inputRecord && !hasRouteHistory(history)) cached.rebuild = true;
  }

  /** Stops the active run of one route (empty routeId = the main route,
   *  like send; omitted route = every route of the chat session). */
  stop(sessionId: string, routeId?: string): void {
    if (routeId === undefined) this.cache.abortSession(sessionId);
    else this.cache.abort(routeCacheKey(sessionId, routeId || DEFAULT_ROUTE_ID));
  }

  /**
   * Cancels one spawned subagent of a chat session by its lifecycle childId.
   * The child belongs to exactly one route session (each route mounts its own
   * spawner registry keyed by that id), so try every cached route until one
   * reports a live entry. False = no live registry entry anywhere (already
   * terminal, foreign id, or no session built).
   */
  cancelSubagent(sessionId: string, childId: string): boolean {
    for (const session of this.cache.sessionsOf(sessionId)) {
      if (session.cancelSubagent(childId)) return true;
    }
    return false;
  }

  /**
   * Releases one route's agent resources (empty routeId = the main route,
   * like send; omitted route = every route of the chat session): aborts any
   * active run, waits for it to settle and disposes the session's plugins.
   * Deleting a cache entry alone is not resource cleanup. Never rejects —
   * disposal failures are reported through the log hook. See
   * RouteSessionCache.dispose for the in-flight build/tombstone semantics.
   *
   * Queued sends and parked steer inputs of the disposed route(s) are DROPPED
   * first — explicit user intent outlives a stop but not the session itself;
   * each dropped send settles through onError (the same fail-fast error a
   * send on a disposed route gets) so its host-side placeholder never hangs.
   */
  async dispose(sessionId: string, routeId?: string): Promise<void> {
    const scope = { sessionId, routeId: routeId === "" ? DEFAULT_ROUTE_ID : routeId };
    this.closing.add(scope);
    try {
      if (scope.routeId === undefined) {
        const prefix = routeKeyPrefix(sessionId);
        this.sends.drop(prefix, this.options.hooks);
        await this.cache.disposeSession(sessionId);
        await Promise.all([...this.turnWrites].filter(([key]) => key.startsWith(prefix)).map(([, writes]) => writes.done));
      } else {
        const key = routeCacheKey(sessionId, scope.routeId);
        this.sends.drop(key, this.options.hooks, true);
        await this.cache.dispose(key);
        await this.turnWrites.get(key)?.done;
      }
    } finally {
      this.closing.delete(scope);
    }
  }

  /** Releases every cached agent session and every in-flight build (e.g. app shutdown). */
  async disposeAll(): Promise<void> {
    const scope = {};
    this.closing.add(scope);
    try {
      this.sends.drop("", this.options.hooks);
      await this.cache.disposeAll();
      await Promise.all([...this.turnWrites.values()].map((writes) => writes.done));
    } finally {
      this.attribution.dispose();
      this.closing.delete(scope);
    }
  }

  private async settleDispose(key: string, session: AgentSession): Promise<void> {
    // 重建已提交新会话时，旧会话的释放不能移除后继请求的权限上下文。
    if (!this.cache.peek(key)) this.buildContexts.delete(key);
    const live = usesLiveSettings(this.options, session);
    if (live) this.retiring.add(session);
    try {
      await session.dispose();
    } catch (err) {
      this.options.hooks.log("error", "session dispose failed", `${key}: ${String(err)}`);
    } finally {
      if (live) {
        this.retiring.delete(session);
        session.permission.retire();
      }
    }
  }

  private async agentFor(
    sessionId: string,
    routeId: string,
    taskId: string,
    messageId: string,
    origin?: PermissionOrigin,
    signal?: AbortSignal,
    buildSignal?: AbortSignal,
  ): Promise<AgentSession> {
    const key = routeCacheKey(sessionId, routeId);
    const context: RouteBuildContext = { sessionId, routeId, taskId, messageId, origin, buildSignal };
    // 本次发送接管路由上下文。若旧构建仍在运行，只有当前请求能在它结束后重新核验。
    this.buildContexts.set(key, context);
    try {
      return await this.cache.agentFor(key, () => !signal?.aborted && this.buildContexts.get(key) === context);
    } catch (err) {
      // A failed build must not pin its context: the next send overwrites
      // it anyway, but deleting keeps failed keys from accumulating.
      if (this.buildContexts.get(key) === context) this.buildContexts.delete(key);
      throw err;
    }
  }

}

import fs from "node:fs/promises";
import path from "node:path";
import type { PermissionDecider, PermissionOrigin } from "@innocenceharness/harness-permissions";
import { createProviderPlugin } from "@innocenceharness/harness-providers";
import { createExecutionScope } from "@innocenceharness/harness-tools";
import type { PendingInputMailbox } from "@innocenceharness/harness-agent-loop";
import type { Message } from "@innocenceharness/harness-session";
import { AgentSession } from "./session";
import type { PermissionAttribution } from "./permission-attribution";
import { decodeTranscript } from "./transcript";
import type { MeteredSnapshot } from "./context-usage";
import type { RuntimeSubagents } from "./runtime-subagents";
import { routeTranscriptFile } from "./turn-persistence";
import { BUILTIN_FALLBACK_PROMPT } from "./agents";
import { RouteSessionCache, sessionDisposedError } from "./route-cache";
import { executionSettings, sameSettings, syncMode, syncPermissions, usesLiveSettings } from "./runtime-settings";
import {
  createSessionToolIndex,
  DEFAULT_ROUTE_ID,
  type PermissionAsk,
  type PluginFactoryContext,
  type RuntimeOptions,
  type RuntimePermissionEvent,
} from "./runtime-types";

export interface RouteBuildContext {
  sessionId: string;
  routeId: string;
  taskId: string;
  messageId: string;
  origin?: PermissionOrigin;
  buildSignal?: AbortSignal;
  /** 老提供方没有随请求带回窗口时，只能按本次构建时的服务与模型回填。 */
  meter?: { providerId: string; modelId: string; window?: number; unambiguous: boolean };
}

export interface RuntimeSessionBuildHost {
  readonly options: RuntimeOptions;
  readonly cache: RouteSessionCache;
  readonly subagents: RuntimeSubagents;
  readonly buildContexts: Map<string, RouteBuildContext>;
  readonly attribution: PermissionAttribution;
  readonly nextId: (prefix: string) => string;
  settleDispose(key: string, session: AgentSession): Promise<void>;
  /**
   * The route key's steer mailbox (interactionMode "steer"): owned by the
   * runtime, shared by every session build of the key so a settings rebuild
   * keeps the same drain target. Absent = sessions are built without a
   * mailbox and steer sends degrade to queue sends.
   */
  pendingInputsFor?(key: string): PendingInputMailbox;
}

/** 只有宿主写出的分叉种子可沿用旧正文、按新会话进行首次装配。 */
const inherited = new WeakSet<Message>();
export function hasRouteHistory(history: readonly Message[]) {
  return history.some(message => !inherited.has(message));
}

/** 先恢复本路由的历史，再分配作用域、激活插件。首次使用的路由可以没有转录。 */
async function readHistory(
  options: RuntimeOptions, sessionId: string, routeId: string,
): Promise<{ history: readonly Message[]; contextUsage?: MeteredSnapshot }> {
  const file = options.transcriptFileFor
    ? options.transcriptFileFor(sessionId, routeId)
    : options.persistDir
      ? routeId === DEFAULT_ROUTE_ID
        ? path.join(options.persistDir, `${sessionId}.jsonl`)
        : routeTranscriptFile(options.persistDir, sessionId, routeId)
      : null;
  if (!file) return { history: [] };
  let raw: string;
  try {
    raw = await fs.readFile(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return { history: [] };
    throw new Error("Session history unavailable");
  }
  const decoded = decodeTranscript(raw, { includeCacheHistory: routeId === DEFAULT_ROUTE_ID });
  if (!decoded.validRecords && raw.trim()) throw new Error("Session history unavailable");
  if (routeId === DEFAULT_ROUTE_ID && decoded.meta?.id === sessionId && decoded.meta.forkedFrom) {
    for (const [i, message] of decoded.history.entries()) {
      if (!decoded.mainMessageTurns.get(i)?.startsWith("fork_")) break;
      inherited.add(message);
    }
  }
  if (routeId !== DEFAULT_ROUTE_ID) return { history: decoded.routes.get(routeId)?.messages ?? [] };
  // 有宿主端口时由它提供最新内存值。独立使用时从同一份转录恢复，不再读一次文件。
  const seed = !options.contextUsageBaseFor && (!decoded.meta || decoded.meta.id === sessionId);
  return { history: decoded.history, ...(seed && { contextUsage: decoded.contextUsage }) };
}

/** Builds one route session, preserving the runtime cache and teardown rules. */
export async function buildSession(host: RuntimeSessionBuildHost, key: string): Promise<AgentSession> {
  const context = host.buildContexts.get(key);
  if (!context) throw sessionDisposedError(key);
  const { sessionId, routeId, taskId, messageId } = context;
  const cached = host.cache.peek(key);
  const { history, contextUsage } = cached
    ? { history: cached.session.history, contextUsage: cached.contextUsage }
    : await readHistory(host.options, sessionId, routeId);

  // 路由可以重新绑定工作区。复用会话授权之前必须重新核对实际根目录和工作树隔离状态。
  const route = { sessionId, routeId, taskId: taskId || undefined, messageId };
  const origin = context.origin ?? {
    kind: "main" as const,
    routeId,
    ...(taskId ? { taskId } : {}),
  };
  let current = true;
  for (const check of cached?.checks ?? []) {
    try { current = await check(origin); } catch { current = false; }
    if (!current) break;
  }
  const routeRoot = await host.options.workspaceRootFor?.(route);
  const isolatedWorktree = (await host.options.isolatedWorktreeFor?.(route)) ?? false;
  if (cached && host.cache.isDisposing(key)) throw sessionDisposedError(key);
  const settings = host.options.settings();
  const workspaceRoot = routeRoot || settings.workspaceRoot || process.cwd();
  const revision = host.options.configurationKey?.();
  const keyFor = (live: boolean) => JSON.stringify([
    executionSettings(settings, live), revision, workspaceRoot, isolatedWorktree, taskId,
  ]);
  const live = cached ? usesLiveSettings(host.options, cached.session) : host.options.liveSettings === true;
  const settingsKey = keyFor(live);
  const reusable = cached && !cached.rebuild && current && sameSettings(cached.settingsKey, settingsKey);
  if (cached && reusable && live) {
    syncMode(cached.session, settings);
    return cached.session;
  }

  // 旧提供方没有步骤快照，继续在构建时固定其限制。动态提供方由步骤回执报告窗口。
  const profiles = settings.profiles.filter((profile) => profile.id === settings.activeProfileId);
  const matches = profiles.length === 1 ? profiles[0].models.filter((model) => model.id === settings.activeModel) : [];
  const model = matches.length === 1 ? matches[0] : undefined;
  const meter = model && {
    providerId: settings.activeProfileId, modelId: model.id, window: model.contextWindow,
    unambiguous: !settings.profiles.some((other) => other !== profiles[0] && other.models.some((entry) => entry.id === model.id)),
  };
  if (cached && reusable) {
    context.meter = meter;
    return cached.session;
  }
  const compaction = {
    contextWindow: model?.contextWindow,
    ...(model?.maxInput !== undefined && { maxInput: model.maxInput }),
    ...(model?.maxOutput !== undefined && { maxOutput: model.maxOutput }),
  };

  // Project traits for the session's effective workspace (route-resolved):
  // feeds the conditional prompt fragments; no hook = empty traits.
  const traits = (await host.options.projectTraitsFor?.(workspaceRoot)) ?? {};

  const owner = { last: { messageId, origin: { ...origin } } };
  const decider: PermissionDecider = {
    ask: async (request, signal) => {
      const current = host.attribution.current(owner);
      const askOrigin = request.origin ?? current.origin;
      const ask: PermissionAsk = {
        requestId: host.nextId("perm"),
        call: request,
        workspaceRoot,
        origin: askOrigin,
        ...(signal ? { signal } : {}),
      };
      return host.options.hooks.askPermission(sessionId, current.messageId, ask);
    },
  };

  // 动态会话在异步构建落地时才安装分类器，不保留构建期间可能已失效的配置。
  const permissionClassifier = host.options.liveSettings ? undefined : host.options.permissionClassifierFor?.(settings);
  const onPermission = (event: RuntimePermissionEvent): void => {
    const current = host.attribution.current(owner);
    host.options.hooks.onPermission?.(sessionId, current.messageId, event);
  };

  const toolIndex = createSessionToolIndex();
  const scope = host.options.sessionScope ? await host.options.sessionScope() : undefined;
  try {
    const spine = host.options.sessionSpine ? await host.options.sessionSpine() : undefined;
    const checks: Array<(origin: PermissionOrigin) => boolean | Promise<boolean>> = [];
    const factoryContext: PluginFactoryContext = {
      continuation: hasRouteHistory(history),
      sessionId,
      routeId,
      taskId: taskId || undefined,
      messageId,
      currentMessageId: () => host.attribution.currentMessageId(owner),
      onReuse: check => { checks.push(check); },
      origin: { ...origin },
      buildSignal: context.buildSignal,
      settings,
      workspaceRoot,
      scope: createExecutionScope("session", undefined, {
        sessionId,
        routeId,
        ...(taskId ? { taskId } : {}),
      }),
      toolIndex,
    };
    const plugins = await host.options.pluginsForSession(factoryContext);
    const create = () => {
      const providerFactory = host.options.providerFactory;
      const sessionPlugins = providerFactory
        ? [...plugins, createProviderPlugin(providerFactory(settings))]
        : plugins;
      return AgentSession.create({
        plugins: sessionPlugins,
        ...(scope ? { scope } : {}),
        ...(spine ? { spine } : {}),
        ...(host.options.sessionSpine ? { requireInjectedSpine: true } : {}),
        workspaceRoot,
        systemPrompt: BUILTIN_FALLBACK_PROMPT,
        compaction,
        agentMode: settings.activeAgentMode ?? "default",
        traits,
        ...(isolatedWorktree ? { isolatedWorktree: true } : {}),
        permission: {
          mode: settings.permissionMode,
          decider,
          ...(host.options.liveSettings ? { liveSettings: true } : {}),
          ...(permissionClassifier ? { classifier: permissionClassifier } : {}),
          audit: (entry) => {
            host.options.hooks.log("info", "permission", {
              mode: entry.mode,
              tool: entry.request.toolName,
              resource: `${entry.request.resource.action}:${entry.request.resource.kind}:${entry.request.resource.scope}`,
              decision: entry.resolution.decision,
              via: entry.resolution.via,
            });
          },
        },
        logger: (level, msg, data) => host.options.hooks.log(level, msg, data),
        telemetry: host.options.telemetry,
        resolveAttachment: host.options.resolveAttachment,
        lifecycle: host.options.hooks.onSubagentLifecycle
          ? host.subagents.lifecycle(key, sessionId, host.options.hooks.onSubagentLifecycle)
          : undefined,
        permissionEvent: onPermission,
        ...(host.pendingInputsFor ? { pendingInputs: host.pendingInputsFor(key) } : {}),
      });
    };
    const session = await (host.options.agentFactory?.(factoryContext, create) ?? create());
    toolIndex.adopt(session.registry.tools);

    for (const message of history) {
      const copy = { role: message.role, parts: [...message.parts] };
      if (inherited.has(message)) inherited.add(copy);
      session.history.push(copy);
    }
    if (host.cache.isDisposing(key)) {
      if (usesLiveSettings(host.options, session)) session.permission.retire();
      await host.cache.releaseInPlace(key, session);
      throw sessionDisposedError(key);
    }
    const dynamic = usesLiveSettings(host.options, session);
    if (!dynamic) context.meter = meter;
    if (host.options.liveSettings) {
      syncPermissions(session, host.options, dynamic ? host.options.settings() : settings);
    }
    host.attribution.bind(session, owner);
    host.cache.commit(key, dynamic === live ? settingsKey : keyFor(dynamic), session, checks, contextUsage);
    if (cached) await host.settleDispose(key, cached.session);
    return session;
  } catch (err) {
    await scope?.dispose().catch(() => {});
    throw err;
  }
}

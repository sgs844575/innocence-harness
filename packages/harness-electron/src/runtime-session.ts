import fs from "node:fs/promises";
import path from "node:path";
import type { PermissionDecider, PermissionOrigin } from "@innocenceharness/harness-permissions";
import { createProviderPlugin } from "@innocenceharness/harness-providers";
import { createExecutionScope } from "@innocenceharness/harness-tools";
import type { PendingInputMailbox } from "@innocenceharness/harness-agent-loop";
import { AgentSession } from "./session";
import { decodeTranscript } from "./transcript";
import { routeTranscriptFile } from "./turn-persistence";
import { BUILTIN_FALLBACK_PROMPT } from "./agents";
import { RouteSessionCache, sessionDisposedError } from "./route-cache";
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
}

export interface RuntimeSessionBuildHost {
  readonly options: RuntimeOptions;
  readonly cache: RouteSessionCache;
  readonly buildContexts: Map<string, RouteBuildContext>;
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

/** 先恢复本路由的历史，再分配作用域、激活插件。首次使用的路由可以没有转录。 */
async function readHistory(options: RuntimeOptions, sessionId: string, routeId: string) {
  const file = options.transcriptFileFor
    ? options.transcriptFileFor(sessionId, routeId)
    : options.persistDir
      ? routeId === DEFAULT_ROUTE_ID
        ? path.join(options.persistDir, `${sessionId}.jsonl`)
        : routeTranscriptFile(options.persistDir, sessionId, routeId)
      : null;
  if (!file) return [];
  let raw: string;
  try {
    raw = await fs.readFile(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return [];
    throw new Error("Session history unavailable");
  }
  const decoded = decodeTranscript(raw);
  if (!decoded.validRecords && raw.trim()) throw new Error("Session history unavailable");
  return routeId === DEFAULT_ROUTE_ID ? decoded.history : decoded.routes.get(routeId)?.messages ?? [];
}

/** Builds one route session, preserving the runtime cache and teardown rules. */
export async function buildSession(host: RuntimeSessionBuildHost, key: string): Promise<AgentSession> {
  const context = host.buildContexts.get(key);
  if (!context) throw sessionDisposedError(key);
  const { sessionId, routeId, taskId, messageId } = context;
  const settings = host.options.settings();
  const settingsKey = JSON.stringify([settings, host.options.configurationKey?.()]);
  const cached = host.cache.peek(key);
  if (cached && cached.settingsKey === settingsKey) return cached.session;
  const history = cached ? cached.session.history : await readHistory(host.options, sessionId, routeId);

  const settingsRoot = settings.workspaceRoot || process.cwd();
  const routeRoot = await host.options.workspaceRootFor?.({
    sessionId,
    routeId,
    taskId: taskId || undefined,
    messageId,
  });
  const workspaceRoot = routeRoot || settingsRoot;
  // S2a 工作树会话判定：驱动子代理工厂为派生会话注册隔离纪律片段
  //（父会话自身的片段由组合根按宿主同一判定注册）。
  const isolatedWorktree =
    (await host.options.isolatedWorktreeFor?.({
      sessionId,
      routeId,
      taskId: taskId || undefined,
      messageId,
    })) ?? false;
  // Project traits for the session's effective workspace (route-resolved):
  // feeds the conditional prompt fragments; no hook = empty traits.
  const traits = (await host.options.projectTraitsFor?.(workspaceRoot)) ?? {};

  const origin = context.origin ?? {
    kind: "main" as const,
    routeId,
    ...(taskId ? { taskId } : {}),
  };
  const decider: PermissionDecider = {
    ask: async (request, signal) => {
      const current = host.buildContexts.get(key) ?? context;
      const askOrigin = request.origin ?? current.origin ?? origin;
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

  // S3 权限分类器：宿主工厂按当次 settings 快照决定是否武装 ask 边界评估轮。
  const permissionClassifier = host.options.permissionClassifierFor?.(settings);
  const onPermission = (event: RuntimePermissionEvent): void => {
    const current = host.buildContexts.get(key) ?? context;
    host.options.hooks.onPermission?.(current.sessionId, current.messageId, event);
  };

  const toolIndex = createSessionToolIndex();
  const scope = host.options.sessionScope ? await host.options.sessionScope() : undefined;
  const spine = host.options.sessionSpine ? await host.options.sessionSpine() : undefined;
  try {
    const factoryContext: PluginFactoryContext = {
      sessionId,
      routeId,
      taskId: taskId || undefined,
      messageId,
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
        compaction: {
          contextWindow: settings.profiles.find((profile) => profile.id === settings.activeProfileId)
            ?.models.find((model) => model.id === settings.activeModel)?.contextWindow,
        },
        agentMode: settings.activeAgentMode ?? "default",
        traits,
        ...(isolatedWorktree ? { isolatedWorktree: true } : {}),
        permission: {
          mode: settings.permissionMode,
          decider,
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
          ? { emit: host.options.hooks.onSubagentLifecycle }
          : undefined,
        permissionEvent: onPermission,
        ...(host.pendingInputsFor ? { pendingInputs: host.pendingInputsFor(key) } : {}),
      });
    };
    const session = await (host.options.agentFactory?.(factoryContext, create) ?? create());
    toolIndex.adopt(session.registry.tools);

    for (const message of history) session.history.push({ role: message.role, parts: [...message.parts] });
    if (host.cache.isDisposing(key)) {
      await host.cache.releaseInPlace(key, session);
      throw sessionDisposedError(key);
    }
    host.cache.commit(key, settingsKey, session);
    if (cached) await host.settleDispose(key, cached.session);
    return session;
  } catch (err) {
    await scope?.dispose().catch(() => {});
    throw err;
  }
}

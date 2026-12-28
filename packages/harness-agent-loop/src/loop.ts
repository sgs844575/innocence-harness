import { ContextManager } from "@innocenceharness/harness-session";
import { createExecutionScope, nextInvocationId, type ExecutionScopeIdentity } from "@innocenceharness/harness-tools";
import type { HarnessEventListener } from "@innocenceharness/harness-session";
import { PermissionEngine } from "@innocenceharness/harness-permissions";
import type { PermissionOrigin, PermissionRequest, PermissionResource } from "@innocenceharness/harness-permissions";
import type {
  FinishReason,
  Provider,
  ProviderModel,
  ToolSpec,
  TurnCompletion,
  TurnMetadata,
  UsageMetadata,
} from "@innocenceharness/harness-providers";
import {
  executeToolInvocation,
  isAbortError,
  toolErrorOutcome,
  type ToolOutcome,
} from "@innocenceharness/harness-tools";
import type { Message, MessagePart, ToolCallPart, ToolResultPart } from "@innocenceharness/harness-session";
import type { Tool, ToolContext, ToolResult, ToolsService } from "@innocenceharness/harness-tools";
import { bindSubagentSpawner, type SubagentSpawner } from "@innocenceharness/harness-agent";
import { classifyModelRequestError, formatUnknownError, streamOneHarnessStep, type AttachmentResolver, type TraceAdapter } from "@innocenceharness/harness-ai-runtime";
import {
  breakdownFromRequest,
  calibrate,
  type RawBreakdown,
} from "@innocenceharness/harness-context-meter";
import type { PendingInputMailbox } from "./pending-inputs";
import { TurnUsage, type StepUsage } from "./turn-usage";

export interface LoopOptions {
  provider: Provider;
  tools: ToolsService;
  permission: PermissionEngine;
  systemPrompt: string;
  workspaceRoot: string;
  onEvent: HarnessEventListener;
  compactor?: ContextManager;
  signal?: AbortSignal;
  toolTimeoutMs?: number;
  /** Extra wait after the timeout abort before a tool is declared unstable. */
  abortGraceMs?: number;
  spawner?: SubagentSpawner;
  /**
   * Run-level identity inherited by every per-invocation scope minted in this
   * loop (sessionId/routeId/taskId/parentInvocationId). Subagent children run
   * with the parent's identity plus the spawning invocation's id.
   */
  scope?: ExecutionScopeIdentity;
  /** Actual request initiator; absent on legacy hosts. */
  permissionOrigin?: PermissionOrigin;
  /** Optional allow-listed observability port injected by the host. */
  telemetry?: TraceAdapter;
  /**
   * Steer mailbox (interactionMode "steer"): user messages parked by the host
   * while this run is active. Drained at every turn top — after the previous
   * turn's inflight tools settled, before the next model step — each entry
   * injected as its own user turn. A remainder when the run ends stays in the
   * mailbox for the host (it becomes a queued follow-up run).
   */
  pendingInputs?: PendingInputMailbox;
  /** 系统提示词分段（技能索引段原文，供计量把技能单列；缺省并入系统提示词）。 */
  systemSegments?: { skills?: string };
  /** 附件解析器（宿主注入：CAS 读取 + 视觉能力门控）；缺省附件以省略注记送达。 */
  resolveAttachment?: AttachmentResolver;
}

export interface LoopResult {
  turns: number;
  /** Text of the final assistant message (empty when aborted early). */
  finalText: string;
  aborted: boolean;
  /** Metadata from each completed native model step; legacy providers have none. */
  stepMetadata: TurnMetadata[];
  /** Finish reason emitted by the final native model step. */
  finishReason?: FinishReason;
  /** 同一轮所有模型请求已知的用量，包含实际执行的上下文摘要。 */
  usage?: UsageMetadata;
  /** The terminal summary emitted to downstream layers. */
  completion: TurnCompletion;
}

export const DEFAULT_TOOL_TIMEOUT_MS = 120_000;

interface ModelStep {
  parts: MessagePart[];
  metadata?: TurnMetadata;
  aborted: boolean;
  error?: string;
}

interface ModelStepRequest {
  usage: StepUsage;
  provider: Provider;
  system: string;
  messages: Message[];
  tools: ToolSpec[];
  signal?: AbortSignal;
  onEvent?: HarnessEventListener;
  telemetry?: TraceAdapter;
  resolveAttachment?: AttachmentResolver;
}

/** 旧提供方直接读取消息，剥离宿主关联字段，保留模型原编号以及同名的工具参数。 */
function legacyProviderHistory(messages: Message[]): Message[] {
  return messages.map(({ role, parts }) => ({
    role,
    parts: parts.map((part) => {
      if (part.type !== "toolCall" && part.type !== "toolResult") return part;
      const { invocationId: _invocationId, ...modelPart } = part;
      return modelPart;
    }),
  }));
}

/**
 * Streams exactly one model step. An opaque model carrier is preferred for
 * production execution; deterministic and legacy providers retain their
 * canonical chat path. Both paths return the same canonical parts so all
 * persistence, permission, and execution policy stays below this boundary.
 */
async function runModelStep(request: ModelStepRequest): Promise<ModelStep> {
  const emitToken = (text: string): void => {
    request.onEvent?.({ type: "token", text });
  };
  const model = providerModel(request.provider);
  const trace = model
    ? request.telemetry?.startModelStep({
        providerId: model.providerId,
        modelId: model.modelId,
      })
    : undefined;
  const completeTrace = (metadata: TurnMetadata | undefined, aborted: boolean, error?: string) => {
    if (!trace || !model) return;
    trace.complete({
      providerId: model.providerId,
      modelId: model.modelId,
      ...(metadata?.usage ? { usage: metadata.usage } : {}),
      finishReason: aborted ? "aborted" : error !== undefined ? "error" : metadata?.finishReason ?? "other",
      aborted,
      ...(metadata?.responseId ? { responseId: metadata.responseId } : {}),
    });
  };
  const parts: MessagePart[] = [];

  if (!model) {
    try {
      for await (const delta of request.provider.chat({
        system: request.system,
        messages: legacyProviderHistory(request.messages),
        tools: request.tools,
        signal: request.signal,
      })) {
        if (delta.type === "text") {
          if (delta.text) {
            parts.push({ type: "text", text: delta.text });
            emitToken(delta.text);
          }
        } else if (delta.type === "thinking") {
          if (delta.text) {
            parts.push({ type: "thinking", text: delta.text });
            request.onEvent?.({ type: "thinking", text: delta.text });
          }
        } else if (delta.type === "toolCall") {
          parts.push({
            type: "toolCall",
            id: delta.id,
            toolName: delta.toolName,
            args: delta.args,
          });
        } else if (delta.type === "usage") {
          request.usage.reported = delta;
        }
      }
    } catch (_error) {
      return request.signal?.aborted
        ? { parts, aborted: true }
        : { parts, aborted: false, error: classifyModelRequestError(_error) };
    }
    return { parts, aborted: request.signal?.aborted === true };
  }

  let metadata: TurnMetadata | undefined;
  let error: string | undefined;
  for await (const event of streamOneHarnessStep({
    model,
    system: request.system,
    messages: request.messages,
    tools: request.tools,
    signal: request.signal,
    resolveAttachment: request.resolveAttachment,
  })) {
    switch (event.type) {
      case "text":
        if (event.text) {
          parts.push({ type: "text", text: event.text });
          emitToken(event.text);
        }
        break;
      case "reasoning":
        if (event.text) {
          parts.push({ type: "thinking", text: event.text });
          request.onEvent?.({ type: "thinking", text: event.text });
        }
        break;
      case "toolCall":
        parts.push({
          type: "toolCall",
          id: event.id,
          toolName: event.toolName,
          args: event.args,
        });
        break;
      case "finish":
        metadata = event.metadata;
        request.usage.metadata = metadata;
        break;
      case "abort":
        completeTrace(metadata, true);
        return { parts, metadata, aborted: true };
      case "error":
        error = event.error.message;
        break;
      case "usage":
        request.usage.reported = event.usage;
        break;
      case "toolResult":
        // Tool definitions are schema-only. Result events have no execution
        // meaning at this boundary and cannot bypass the Harness executor.
        break;
    }
  }
  completeTrace(metadata, request.signal?.aborted === true, error);
  return { parts, metadata, aborted: request.signal?.aborted === true, ...(error ? { error } : {}) };
}

/** Narrows the optional opaque-model extension without changing legacy providers. */
function providerModel(provider: Provider): ProviderModel | undefined {
  const candidate = provider as Provider & { model?: unknown };
  const model = candidate.model;
  if (!model || typeof model !== "object") return undefined;
  const value = model as Partial<ProviderModel>;
  return typeof value.providerId === "string" && typeof value.modelId === "string"
    ? value as ProviderModel
    : undefined;
}

/** Best-effort model id probe for meter metadata (absent on legacy providers). */
function providerModelId(provider: Provider): string | undefined {
  return providerModel(provider)?.modelId;
}

/**
 * Context compaction still accepts the legacy provider contract. When a model
 * carrier is present, adapt one controlled model step to that contract rather
 * than falling through to a handwritten transport.
 */
function providerForCompaction(provider: Provider, usage: TurnUsage, telemetry?: TraceAdapter): Provider {
  const legacy = !providerModel(provider);
  return {
    id: provider.id,
    async *chat(request) {
      const observed = usage.beginStep();
      if (legacy) {
        for await (const delta of provider.chat(request)) {
          if (delta.type === "usage") observed.reported = delta;
          yield delta;
        }
        return;
      }
      const step = await runModelStep({
        usage: observed,
        provider,
        system: request.system,
        messages: request.messages,
        tools: request.tools,
        signal: request.signal,
        telemetry,
      });
      if (step.aborted) return;
      for (const part of step.parts) {
        if (part.type === "text") yield { type: "text", text: part.text };
        else if (part.type === "thinking") yield { type: "thinking", text: part.text };
        else if (part.type === "toolCall") {
          yield {
            type: "toolCall",
            id: part.id,
            toolName: part.toolName,
            args: part.args,
          };
        }
      }
    },
  };
}

/**
 * The readable agent loop: stream one model step, gate every tool call
 * through the permission engine (one ask at a time, in call order), execute
 * the calls of a turn under the shared/exclusive policy (read-only and
 * delegated calls overlap; write-class calls run alone), feed results back in
 * call order, and repeat until the model answers without tool calls. The
 * input is the canonical user message (already skill-expanded and
 * processor-run by the session); tool-result user turns pushed by the loop
 * itself never pass through processors.
 */
export async function runLoop(
  history: Message[],
  input: Message,
  opts: LoopOptions,
): Promise<LoopResult> {
  const {
    provider,
    tools,
    permission,
    systemPrompt,
    workspaceRoot,
    onEvent,
    compactor,
    signal,
    telemetry,
    resolveAttachment,
  } = opts;
  const toolTimeoutMs = opts.toolTimeoutMs ?? DEFAULT_TOOL_TIMEOUT_MS;
  const isChildRun = opts.permissionOrigin?.kind === "subagent";

  // Shallow copy: history owns its entries even when the caller reuses the
  // canonical Message object it passed in.
  history.push({ role: input.role, parts: [...input.parts] });

  const baseToolCtx = {
    workspaceRoot,
    signal: signal ?? new AbortController().signal,
    log: () => {}, // session installs a real logger over onEvent
  };

  let aborted = false;
  let turns = 0;
  const stepMetadata: TurnMetadata[] = [];
  const turnUsage = new TurnUsage();
  let lastPrimary: StepUsage | undefined;
  let terminalError = false;
  /** Transcript block appended by the fatal-error path; diagnostic chrome,
   *  stripped from finalText (the model's own answer text). */
  let terminalBlock: string | undefined;
  const compactionProvider = providerForCompaction(provider, turnUsage, telemetry);

  // 计量构造（主循环与收尾步共用，仅工具清单实参不同）：技能索引段缺省并入
  // 系统提示词类（LoopOptions.systemSegments 未提供该段时）。
  const measure = (toolSpecs: ToolSpec[]): RawBreakdown =>
    breakdownFromRequest({
      systemSegments: {
        prompt: systemPrompt,
        ...(opts.systemSegments?.skills ? { skills: opts.systemSegments.skills } : {}),
      },
      tools: toolSpecs.map((spec) => ({
        name: spec.name,
        schemaText: `${spec.description}\n${JSON.stringify(spec.parameters ?? {})}`,
      })),
      messages: history,
    });

  try {
    // 无轮次上限：循环由模型的自然收尾（无工具调用的文本结论）、中止信号
    // 或终态错误结束；失控保护交给用户停止、上下文压缩与配额计费。
    for (let turn = 1; ; turn++) {
      if (signal?.aborted) break;
      turns = turn;

      // Steer 注入：运行中泊入的用户消息在下一轮模型步之前入账（在飞工具
      // 已于上一轮末尾落定）——每条各自成一个 user 轮，不经消息处理器。
      const steered = opts.pendingInputs?.drain() ?? [];
      for (const input of steered) {
        history.push({ role: "user", parts: [...input.message.parts] });
      }
      // 持久化监听器须在压缩替换历史前捕获所有已入账的引导消息。
      onEvent({ type: "turnStart", turn });

      const specs = tools.specs();
      if (compactor) {
        const before = history.length;
        const overhead = Math.ceil((systemPrompt.length + JSON.stringify(specs).length) / 4);
        const compacted = await compactor.maybeCompact(history, compactionProvider, signal, overhead);
        if (compacted) onEvent({ type: "compaction", removedMessages: before - history.length + 1 });
      }

      const rawBreakdown = measure(specs);
      lastPrimary = turnUsage.beginStep();
      const step = await runModelStep({
        usage: lastPrimary,
        provider,
        system: systemPrompt,
        messages: history,
        tools: specs,
        signal,
        onEvent,
        telemetry,
        resolveAttachment,
      });
      if (step.metadata?.usage && step.metadata.usage.inputTokens !== undefined) {
        onEvent({
          type: "contextUsage",
          snapshot: calibrate(rawBreakdown, step.metadata.usage.inputTokens, {
            modelId: providerModelId(provider),
            cachedInputTokens: step.metadata.usage.cachedInputTokens,
          }),
        });
      }
      if (step.metadata) stepMetadata.push(step.metadata);
      if (step.aborted) {
        aborted = true;
        break;
      }
      if (step.error) {
        terminalError = true;
        terminalBlock = appendTerminalError(history, step.parts, step.error, onEvent, isChildRun);
        onEvent({ type: "error", message: step.error, fatal: true });
        break;
      }

      const parts = step.parts;
      if (parts.length === 0) break;

      const calls = parts.filter(
        (part): part is ToolCallPart => part.type === "toolCall",
      );

      /** Per-call preparation. Complete args are carried unchanged by
       * history, events, permission requests and audit records. */
      interface PreparedCall {
        tool?: Tool;
        ctx: ToolContext;
        resource?: PermissionResource;
        args: Record<string, unknown>;
        failure?: string;
      }
      // 模型可能在同一步复用调用 ID。用原始调用对象区分参数、资源和执行作用域。
      const prepared = new Map<ToolCallPart, PreparedCall>();
      for (const part of calls) {
        const completeArgs = structuredClone(part.args);
        const tool = tools.get(part.toolName);
        // Fresh scope per invocation — never a session-level reused one —
        // inheriting the run identity. The spawner handed to this invocation
        // is bound to the same scope so subagent children inherit it.
        const scope = createExecutionScope(tool?.name ?? part.toolName, undefined, opts.scope);
        const invocationCtx: ToolContext = {
          ...baseToolCtx,
          scope,
          // 绑定历史访问器（S2b）：Task 的 inheritContext 请求由此兑现为
          // 有界父会话尾部；快照拷贝保持账本只读语义。
          subagent: opts.spawner
            ? bindSubagentSpawner(opts.spawner, scope, () => [...history])
            : undefined,
        };
        if (!tool) {
          prepared.set(part, { args: completeArgs, ctx: invocationCtx });
          continue;
        }
        try {
          await tool.validateArgs?.(structuredClone(completeArgs));
          const resource = await tool.permissionResource(structuredClone(completeArgs), invocationCtx);
          prepared.set(part, { tool, ctx: invocationCtx, resource, args: completeArgs });
        } catch (error) {
          // Keep the original invocation visible even when preparation fails.
          const reason = formatUnknownError(error);
          prepared.set(part, {
            tool,
            ctx: invocationCtx,
            args: completeArgs,
            failure: `工具调用准备失败：${reason}`,
          });
        }
      }

      // Persisted assistant message: tool arguments enter history unchanged.
      const withCompleteArgs = (part: MessagePart): MessagePart => {
        if (part.type !== "toolCall") return part;
        const { ctx, args } = prepared.get(part)!;
        return {
          ...part, args: structuredClone(args),
          ...(isChildRun ? {} : { invocationId: ctx.scope.invocationId }),
        };
      };
      // 合并一次、两处共享同一结果（mergeTextParts 历史上会改写入参 text，
      // 二次调用会把正文拼重）。
      const assistantParts = mergeTextParts(parts).map(withCompleteArgs);
      history.push({ role: "assistant", parts: assistantParts });
      // 事件与历史同一合并语义：交错流下消费者看到同样的连续正文段。
      onEvent({ type: "assistantMessage", parts: assistantParts });

      if (calls.length === 0) break;

      // 同轮并行执行策略（读写锁）：只读与 delegated（子代理）调用彼此重叠
      // 并行——多条 Task 同轮发出即真并行（spawner 侧自限并发）；写类调用
      // 独占——启动前等全部在飞调用落定，落定期间停止同样失败关闭。启动阶段
      // 本身保持调用顺序：权限询问一次只浮出一张卡（webview 单卡 UI），工具
      // 结果仍按调用序入账（finish 按下标落位，事件按完成时刻流出）。
      const resultParts: ToolResultPart[] = [];
      const inflight: Promise<void>[] = [];
      for (const [index, part] of calls.entries()) {
        const item = prepared.get(part)!;
        const { invocationId } = item.ctx.scope;
        const started = Date.now();
        const toolTrace = part.toolName.startsWith("mcp__")
          ? telemetry?.startMcpCall({
              sessionId: opts.scope?.sessionId,
              invocationId,
              toolName: part.toolName,
            })
          : telemetry?.startToolInvocation({
              sessionId: opts.scope?.sessionId,
              taskId: opts.scope?.taskId,
              routeId: opts.scope?.routeId,
              invocationId,
              toolName: part.toolName,
            });
        const finish = (
          content: string,
          isError: boolean,
          outcome: ToolOutcome,
          { images, previewRef, denialNote }: Pick<ToolResult, "images" | "previewRef"> & { denialNote?: string } = {},
        ) => {
          // 子代理事件会被归档，附注只随本次工具结果进入子代理的模型历史。
          const modelContent = denialNote === undefined ? content : `${content}\n\nUser note:\n${denialNote}`;
          // 内联字节只进模型历史。已保存的图像通过同一引用回放和预览。
          const preview = previewRef && !isError ? { previewRef } : {};
          resultParts[index] = {
            type: "toolResult",
            toolCallId: part.id,
            ...(isChildRun ? {} : { invocationId }),
            content: modelContent,
            ...(images && images.length > 0 ? { images } : {}),
            ...preview,
            isError: isError || undefined,
          };
          onEvent({
            type: "toolResult",
            toolCallId: part.id,
            content: isChildRun ? content : modelContent,
            ...preview,
            isError: isError || undefined,
            durationMs: Date.now() - started,
            invocationId,
            resource: item.resource,
            outcome,
          });
          toolTrace?.complete(
            outcome === "aborted" ? "aborted" : outcome === "error" ? "error" : "stop",
          );
        };
        const failClosed = (content: string) => finish(content, true, "error");

        onEvent({
          type: "toolCall",
          id: part.id,
          call: { toolName: part.toolName, args: item.args },
          invocationId,
        });

        // Stopped mid-turn: fail the remaining calls closed without touching
        // the permission chain — a stopped run must never prompt again. The
        // outcome is "aborted" (same rule as M3): user-stop terminations must
        // not inflate tool error rates in outcome-aggregating hosts.
        if (signal?.aborted) {
          finish("运行已中止", true, "aborted");
          continue;
        }

        if (!item.tool) {
          failClosed(`未知工具：${part.toolName}`);
          continue;
        }
        if (item.failure !== undefined) {
          failClosed(item.failure);
          continue;
        }

        const correlation = {
          ...(opts.permissionOrigin ? { origin: opts.permissionOrigin } : {}),
          invocationId,
        };
        const request: PermissionRequest = {
          toolName: item.tool.name,
          resource: item.resource!,
          args: structuredClone(item.args),
          toolCallId: part.id,
          ...correlation,
        };
        let resolution;
        let denialNote: string | undefined;
        try {
          const detailed = await permission.resolveWithDenialNote(request, {
            readOnly: item.tool.readOnly,
            sideEffect: item.tool.sideEffect,
          }, signal);
          resolution = detailed.resolution;
          denialNote = detailed.denialNote;
        } catch (error) {
          if (signal?.aborted || isAbortError(error)) {
            finish("运行已中止", true, "aborted");
          } else {
            failClosed(formatUnknownError(error));
          }
          continue;
        }
        onEvent({
          type: "permission",
          id: part.id,
          toolName: part.toolName,
          resolution,
          ...correlation,
        });

        if (resolution.decision === "deny") {
          finish(`Permission denied: ${resolution.reasonCode ?? resolution.via}`, true, "error", { denialNote });
          continue;
        }

        // Permission granted: hand the invocation to the executor, which owns
        // the derived AbortController, middleware chain, real abort-on-timeout
        // and outcome standardization. Complete args are retained in history,
        // events, audit and telemetry. Delegated tools (subagent runs) skip the session deadline:
        // they own their budget (caller-set timeouts) and are
        // stopped by the run signal, never by a wall-clock guess (repo rule:
        // no default timeout while waiting on subagents). Tools that await a
        // HUMAN answer (ask_user) skip it for the same reason — the question
        // card has no honest deadline, only the stop signal ends the wait.
        const invocationTimeoutMs =
          item.tool.sideEffect === "delegated" || item.tool.awaitsUser === true
            ? 0
            : toolTimeoutMs;
        // 写类（非只读且非 none/delegated 副作用）独占执行：等所有在飞的
        // 共享调用落定再启动，等待期间停止则失败关闭（停止不得再开新工具）。
        const exclusive =
          !item.tool.readOnly &&
          item.tool.sideEffect !== "none" &&
          item.tool.sideEffect !== "delegated";
        if (exclusive) {
          await Promise.allSettled(inflight.splice(0));
          if (signal?.aborted) {
            finish("运行已中止", true, "aborted");
            continue;
          }
        }
        const execution = (async () => {
          try {
            const result = await executeToolInvocation(
              {
                toolName: item.tool!.name,
                args: structuredClone(item.args),
                ctx: item.ctx,
                parentSignal: signal,
              },
              tools.middlewares(),
              {
                timeoutMs: invocationTimeoutMs,
                abortGraceMs: opts.abortGraceMs,
                execute: (_signal, ctx) => item.tool!.execute(structuredClone(item.args), ctx),
              },
            );
            finish(
              result.content,
              result.isError === true,
              result.isError === true ? "error" : "success",
              { images: result.images, previewRef: result.previewRef },
            );
          } catch (err) {
            // Tool failures feed back to the model instead of killing the loop.
            // With the run stopped, any failure shape counts as aborted.
            const outcome = toolErrorOutcome(err, { parentAborted: signal?.aborted === true });
            finish(toolFailureMessage(err, outcome), true, outcome);
          }
        })();
        // 独占调用在此直接等落定（启动阶段顺序推进 = 后续调用不会插进来）；
        // 共享调用挂起在飞，循环末尾统一等齐。
        if (exclusive) {
          await execution;
        } else {
          inflight.push(execution);
        }
      }
      await Promise.allSettled(inflight);
      history.push({ role: "user", parts: resultParts });
    }
  } catch (err) {
    if (isAbortError(err)) {
      aborted = true;
    } else {
      terminalError = true;
      const message = formatUnknownError(err);
      terminalBlock = appendTerminalError(history, [], message, onEvent, isChildRun);
      onEvent({
        type: "error",
        message,
        fatal: true,
      });
    }
  }

  // A mid-tool stop surfaces as aborted tool results that never throw: the
  // loop flag must reflect the signal at exit, not just thrown abort errors.
  if (signal?.aborted) aborted = true;

  const last = [...history].reverse().find((message) => message.role === "assistant");
  const lastText =
    last?.parts.filter((part) => part.type === "text").map((part) => part.text).join("") ?? "";
  const finalText =
    terminalBlock !== undefined && lastText.endsWith(terminalBlock)
      ? lastText.slice(0, lastText.length - terminalBlock.length)
      : lastText;
  // 末次请求若中断，可沿用已知的计量归属，但不能借用上一步的响应编号或结束原因。
  const finalStep = lastPrimary?.metadata;
  const attribution = finalStep ?? stepMetadata.at(-1);
  const finishReason = finalStep?.finishReason;
  const accounting = turnUsage.summary();
  const completion: TurnCompletion = {
    ...(attribution?.providerId ? { providerId: attribution.providerId } : {}),
    ...(attribution?.modelId ? { modelId: attribution.modelId } : {}),
    ...accounting,
    finishReason: aborted ? "aborted" : terminalError ? "error" : finishReason ?? "stop",
    aborted,
    ...(finalStep?.responseId ? { responseId: finalStep.responseId } : {}),
  };
  onEvent({ type: "done", turns, completion });
  return {
    turns,
    finalText,
    aborted,
    stepMetadata,
    ...(finishReason ? { finishReason } : {}),
    ...(accounting.usage ? { usage: accounting.usage } : {}),
    completion,
  };
}

/** Keeps every streamed text/thinking fragment plus the complete fatal
 * diagnostic in canonical history so transcript replay matches the live UI.
 * Returns the appended diagnostic block so callers can strip it from
 * answer-text views. */
function appendTerminalError(
  history: Message[],
  streamedParts: readonly MessagePart[],
  error: string,
  onEvent: HarnessEventListener,
  isChildRun: boolean,
): string {
  const block = `\n\n> ⚠️ ${error}\n`;
  const completeParts = structuredClone([...streamedParts]);
  // 响应中断时尚未进入工具准备阶段，已收到的每次调用仍需独立的失败回执。
  const failed = completeParts.filter((part): part is ToolCallPart => part.type === "toolCall").map((call) => {
    const invocationId = nextInvocationId();
    if (!isChildRun) call.invocationId = invocationId;
    const result: ToolResultPart = {
      type: "toolResult",
      toolCallId: call.id,
      ...(isChildRun ? {} : { invocationId }),
      content: `模型响应在工具调用执行前失败：${error}`,
      isError: true,
    };
    return { call, invocationId, result };
  });
  history.push({
    role: "assistant",
    parts: mergeTextParts([...completeParts, { type: "text", text: block }]),
  });
  if (!failed.length) return block;
  history.push({ role: "user", parts: failed.map(({ result }) => result) });
  for (const { call, invocationId, result } of failed) {
    onEvent({ type: "toolCall", id: call.id, invocationId, call: { toolName: call.toolName, args: call.args } });
    onEvent({
      type: "toolResult",
      toolCallId: call.id,
      invocationId,
      content: result.content,
      isError: true,
      durationMs: 0,
      outcome: "error",
    });
  }
  return block;
}

function toolFailureMessage(error: unknown, outcome: ToolOutcome): string {
  if (error !== undefined && error !== null && error !== "") return formatUnknownError(error);
  switch (outcome) {
    case "aborted":
      return "工具执行已中止";
    case "timeout":
      return "工具执行超时";
    case "unstable":
      return "工具执行不稳定：TOOL_UNSTABLE";
    default:
      return "工具执行出错";
  }
}

/** Collapses consecutive text/thinking deltas into one part (readable history,
 * clean transcripts). Never mutates the input parts: a merge replaces the tail
 * with a fresh part object, so callers may re-run it over the same array. */
function mergeTextParts(parts: MessagePart[]): MessagePart[] {
  const merged: MessagePart[] = [];
  for (const part of parts) {
    const last = merged[merged.length - 1];
    if (part.type === "text" && last?.type === "text") {
      merged[merged.length - 1] = { ...last, text: last.text + part.text };
    } else if (part.type === "thinking" && last?.type === "thinking") {
      merged[merged.length - 1] = { ...last, text: last.text + part.text };
    } else {
      merged.push(part);
    }
  }
  return merged;
}

import type { ContextManager } from "@innocenceharness/harness-session";
import { createExecutionScope, nextInvocationId, type ExecutionScopeIdentity } from "@innocenceharness/harness-tools";
import type { HarnessEventListener } from "@innocenceharness/harness-session";
import { PermissionEngine } from "@innocenceharness/harness-permissions";
import type { PermissionOrigin, PermissionRequest, PermissionResolution, PermissionResource } from "@innocenceharness/harness-permissions";
import type {
  FinishReason,
  Provider,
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
import { formatUnknownError, type AttachmentResolver, type TraceAdapter } from "@innocenceharness/harness-ai-runtime";
import { appendPendingInputs, type PendingInputMailbox } from "./pending-inputs";
import { TurnUsage, type StepUsage } from "./turn-usage";
import { createStepRunner } from "./provider-step";
import { ModelStepOutput } from "./model-step";
import { appendInput, appendResults, ResultReceipts, type InputReceipt } from "./append-receipts";

export interface LoopOptions {
  /** 随当前输入移交的回执，入账即消费。 */
  inputReceipts?: InputReceipt[];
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
    tools,
    permission,
    workspaceRoot,
    onEvent,
    signal,
    telemetry,
  } = opts;
  const toolTimeoutMs = opts.toolTimeoutMs ?? DEFAULT_TOOL_TIMEOUT_MS;
  const isChildRun = opts.permissionOrigin?.kind === "subagent";

  appendInput(history, input, opts.inputReceipts);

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
  const requestStep = createStepRunner(opts, turnUsage);
  let output: ModelStepOutput | undefined;

  try {
    // 无轮次上限：循环由模型的自然收尾（无工具调用的文本结论）、中止信号
    // 或终态错误结束；失控保护交给用户停止、上下文压缩与配额计费。
    for (let turn = 1; ; turn++) {
      if (signal?.aborted) break;
      turns = turn;
      lastPrimary = undefined;

      // Steer 注入：运行中泊入的用户消息在下一轮模型步之前入账（在飞工具
      // 已于上一轮末尾落定）——每条各自成一个 user 轮，不经消息处理器。
      if (opts.pendingInputs?.size()) {
        await appendPendingInputs(history, opts.pendingInputs, signal);
        if (signal?.aborted) break;
      }
      // 持久化监听器须在压缩替换历史前捕获所有已入账的引导消息。
      onEvent({ type: "turnStart", turn });

      output = new ModelStepOutput(onEvent);
      const response = await requestStep(history, output);
      if (!response) {
        aborted = true;
        break;
      }
      const { step, parallel } = response;
      lastPrimary = response.primary;
      if (step.metadata) stepMetadata.push(step.metadata);
      if (step.aborted) {
        output.drain();
        aborted = true;
        break;
      }
      if (step.error) {
        terminalError = true;
        terminalBlock = appendTerminalError(history, output, step.error, onEvent, isChildRun);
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
      let afterMutation = false;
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
          // 首批仍在发布助手消息前校验资源。排在写操作之后的资源须等前序写入落定。
          const resource = afterMutation ? undefined
            : await tool.permissionResource(structuredClone(completeArgs), invocationCtx);
          prepared.set(part, { tool, ctx: invocationCtx, resource, args: completeArgs });
          if (!tool.readOnly && tool.sideEffect !== "none") afterMutation = true;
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
      const receipts = new Map<ToolResultPart, ResultReceipts>();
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
            ...(isChildRun ? {} : { invocationId, outcome }),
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
          call: { toolName: part.toolName, args: structuredClone(item.args) },
          invocationId,
        });
        output.afterCall();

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

        // 顺序执行时，以当前文件作为审批基准，审批后不再重新绑定。
        if (!item.resource) {
          try {
            item.resource = await item.tool.permissionResource(structuredClone(item.args), item.ctx);
          } catch (error) {
            if (signal?.aborted || isAbortError(error)) finish("运行已中止", true, "aborted");
            else failClosed("工具调用准备失败：" + formatUnknownError(error));
            continue;
          }
          if (signal?.aborted) {
            finish("运行已中止", true, "aborted");
            continue;
          }
        }

        const correlation = {
          ...(opts.permissionOrigin ? { origin: opts.permissionOrigin } : {}),
          invocationId,
        };
        const request: PermissionRequest = {
          toolName: item.tool.name,
          resource: item.resource,
          args: structuredClone(item.args),
          toolCallId: part.id,
          ...correlation,
        };
        let resolution: PermissionResolution;
        let denialNote: string | undefined;
        const revision = permission.getRevision?.();
        const changed = () => revision !== permission.getRevision?.();
        try {
          const detailed = await permission.resolveWithDenialNote(request, {
            readOnly: item.tool.readOnly,
            sideEffect: item.tool.sideEffect,
          }, signal);
          // 事件本身就能触发计划批准，不能等到执行工具时才拦截过期的人工决定。
          if (changed()) {
            resolution = {
              decision: "deny", via: "permissionChanged", reasonCode: "permissionChanged",
              reason: "权限配置已变更，本次操作未获授权", ...(request.origin && { origin: request.origin }),
            };
          } else {
            resolution = detailed.resolution;
            denialNote = detailed.denialNote;
          }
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
        const exclusive = !parallel || (
          !item.tool.readOnly && item.tool.sideEffect !== "none" && item.tool.sideEffect !== "delegated"
        );
        if (exclusive) {
          await Promise.allSettled(inflight.splice(0));
          if (signal?.aborted) {
            finish("运行已中止", true, "aborted");
            continue;
          }
        }
        const staleApproval = "Permission denied: permissionChanged";
        if (changed()) {
          failClosed(staleApproval);
          continue;
        }
        const execution = (async () => {
          try {
            const appends = new ResultReceipts();
            const childId = isChildRun ? opts.permissionOrigin?.childId : undefined;
            const result = await executeToolInvocation(
              {
                ...(childId ? { childId } : {}),
                onResultAppended: appends.register,
                toolName: item.tool!.name,
                args: structuredClone(item.args),
                ctx: item.ctx,
                parentSignal: signal,
              },
              tools.middlewares(),
              {
                timeoutMs: invocationTimeoutMs,
                abortGraceMs: opts.abortGraceMs,
                // 中间件也可能异步等待。执行体开始后不撤回或自动重放已执行的操作。
                execute: (_signal, ctx) => changed()
                  ? Promise.resolve({ content: staleApproval, isError: true })
                  : item.tool!.execute(structuredClone(item.args), ctx),
              },
            );
            // 主动收尾的工具可能返回部分输出。只认工具明确标记的中止或超时，不能用迟到的停止改判。
            const { outcome, isError } = result;
            const failure = outcome === "aborted" || outcome === "timeout" ? outcome : "error";
            finish(
              result.content,
              isError === true,
              isError === true ? failure : "success",
              { images: result.images, previewRef: result.previewRef },
            );
            appends.track(resultParts[index], receipts);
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
      appendResults(history, resultParts, receipts);
    }
  } catch (err) {
    output?.drain();
    if (isAbortError(err)) {
      aborted = true;
    } else {
      terminalError = true;
      const message = formatUnknownError(err);
      terminalBlock = appendTerminalError(history, undefined, message, onEvent, isChildRun);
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
  const finishReason = finalStep?.finishReason;
  const accounting = turnUsage.summary(finalStep ?? stepMetadata.at(-1));
  const completion: TurnCompletion = {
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
  output: ModelStepOutput | undefined,
  error: string,
  onEvent: HarnessEventListener,
  isChildRun: boolean,
): string {
  const block = `\n\n> ⚠️ ${error}\n`;
  const completeParts = structuredClone(output?.parts ?? []);
  // 响应中断时尚未进入工具准备阶段，已收到的每次调用仍需独立的失败回执。
  const failed = completeParts.filter((part): part is ToolCallPart => part.type === "toolCall").map((call) => {
    const invocationId = nextInvocationId();
    if (!isChildRun) call.invocationId = invocationId;
    const result: ToolResultPart = {
      type: "toolResult",
      toolCallId: call.id,
      ...(isChildRun ? {} : { invocationId, outcome: "error" }),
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
    output?.afterCall();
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

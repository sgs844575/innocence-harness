import type { CacheReport } from "@innocenceharness/harness-context-meter";
import type {
  FinishReason,
  Message,
  ProviderModel,
  ToolSpec,
  TurnMetadata,
  UsageMetadata,
} from "@innocenceharness/harness-providers";
import { generateText, stepCountIs, streamText, type ContentPart, type TextStreamPart } from "ai";
import { hasUsage, toStreamUsageMetadata, toUsageMetadata } from "./metadata";
import { modelCalls } from "./model-calls";
import type { AttachmentResolver } from "./message-mapping";
import { modelProtocolOf } from "./request-options";
import { hasMediaOutput, outputAfterUsage } from "./model-output";
import { prepareModelInput, ModelInputError } from "./step-input";
import type { SchemaOnlyTools } from "./tool-mapping";
import { createTextToolCallGate, textToolCallTable } from "./text-tool-calls";

export interface StreamOneHarnessStepRequest {
  model: ProviderModel;
  system: string;
  messages: readonly Message[];
  tools: readonly ToolSpec[];
  signal?: AbortSignal;
  /** 单次请求的重试上限；缺省保留运行时默认值。 */
  maxRetries?: number;
  /** 每次实际派发完成时唯一通知，包含没有用量的重试。 */
  onCacheReport?: (report: CacheReport) => void;
  /** 由调用方在内存中处理原始错误；提供后不记录原始异常，错误事件仅保留通用提示。 */
  onError?: (error: unknown) => void;
  /** 附件解析器（宿主注入：CAS 读取 + 视觉能力门控）；缺省时附件以省略注记送达。 */
  resolveAttachment?: AttachmentResolver;
}

export type HarnessStepEvent =
  | { type: "text"; text: string }
  | { type: "reasoning"; text: string }
  | { type: "toolCall"; id: string; toolName: string; args: Record<string, unknown> }
  | { type: "toolResult"; id: string; toolName: string; content: string; isError?: boolean }
  | { type: "usage"; usage: UsageMetadata }
  | { type: "finish"; metadata: TurnMetadata }
  | { type: "abort" }
  | { type: "error"; error: { message: string } };

type ModelPart = TextStreamPart<SchemaOnlyTools> | ContentPart<SchemaOnlyTools>;

/** 只调用模型一步。工具仅带声明，由调用方统一走审批与执行。 */
export async function* streamOneHarnessStep(
  request: StreamOneHarnessStepRequest,
): AsyncGenerator<HarnessStepEvent> {
  const { model, signal, onError } = request;
  if (signal?.aborted) {
    yield { type: "abort" };
    return;
  }
  const sensitive = model.requestOptions?.customParameters !== undefined;
  const failure = (error: unknown): HarnessStepEvent => {
    onError?.(error);
    const generic = onError || (sensitive && !(error instanceof ModelInputError));
    return { type: "error", error: generic ? { message: "Model request failed" } : toError(error) };
  };
  // 空工具表仍允许旧模型的文本标记回退。明确禁用的模型连解析器都不创建。
  const gate = model.capabilities?.tools === false ? undefined : createTextToolCallGate(textToolCallTable(request.tools));
  let failed = false;
  const content = function* (part: ModelPart): Generator<HarnessStepEvent> {
    if (failed) return;
    if (part.type === "text" || part.type === "text-delta") {
      const text = gate ? gate.pushText(part.text) : part.text;
      if (text) yield { type: "text", text };
    } else if (part.type === "reasoning" || part.type === "reasoning-delta") {
      if (part.text) yield { type: "reasoning", text: part.text };
    } else if (part.type === "file" || (part.type === "raw" && hasMediaOutput(part.rawValue))) {
      failed = true;
      yield failure(new ModelInputError("This request cannot return non-text output"));
    } else if (part.type === "tool-call" || part.type === "tool-result" || part.type === "tool-error") {
      if (part.type === "tool-call" && part.providerExecuted) {
        failed = true;
        yield failure(new ModelInputError("Provider-executed tools cannot be run as local tools"));
        return;
      }
      if (!gate) {
        failed = true;
        yield failure(new ModelInputError("Tool calls are disabled for this model"));
        return;
      }
      const id = part.toolCallId;
      const toolName = part.toolName;
      if (part.type === "tool-call") {
        yield { type: "toolCall", id, toolName, args: toRecord(part.input) };
      } else if (part.type === "tool-result") {
        yield { type: "toolResult", id, toolName, content: stringifyToolOutput(part.output) };
      } else {
        const reason = sensitive || onError ? "Model tool call failed" : toError(part.error).message;
        yield { type: "toolResult", id, toolName, content: reason, isError: true };
      }
    }
  };
  const flush = function* (): Generator<HarnessStepEvent> {
    const held = gate?.flushAsText();
    if (held) yield { type: "text", text: held };
  };
  const finalize = function* (): Generator<HarnessStepEvent> {
    signal?.throwIfAborted();
    if (failed) {
      yield* flush();
      return;
    }
    for (const output of gate?.finalize() ?? []) {
      if (output.kind === "text") {
        if (output.text) yield { type: "text", text: output.text };
      } else {
        for (const call of output.calls) {
          signal?.throwIfAborted();
          yield { type: "toolCall", id: call.id, toolName: call.toolName, args: call.args };
        }
      }
    }
  };
  const finish = function* (
    finishReason: FinishReason,
    usage: UsageMetadata,
    responseId?: string,
  ): Generator<HarnessStepEvent> {
    if (!gate && finishReason === "tool-calls" && !failed) {
      failed = true;
      yield failure(new ModelInputError("Tool calls are disabled for this model"));
    }
    yield* finalize();
    signal?.throwIfAborted();
    yield {
      type: "finish",
      metadata: {
        providerId: model.providerId, modelId: model.modelId,
        ...(hasUsage(usage) ? { usage } : {}),
        finishReason: failed ? "error" : finishReason,
        ...(responseId ? { responseId } : {}),
      },
    };
  };

  const calls = modelCalls(model, request.onCacheReport);
  const controlled = model.callGate !== undefined;
  try {
    const options = { ...(await prepareModelInput(request, false, calls)), stopWhen: stepCountIs(1) };
    signal?.throwIfAborted();
    const protocol = modelProtocolOf(model);
    if (model.capabilities?.streaming === false) {
      const result = await generateText(options);
      signal?.throwIfAborted();
      if (hasMediaOutput(result.response.body)) {
        failed = true;
        yield failure(new ModelInputError("This request cannot return non-text output"));
      }
      for (const part of result.content) {
        signal?.throwIfAborted();
        yield* content(part);
      }
      signal?.throwIfAborted();
      const usage = toUsageMetadata(result.usage, protocol);
      if (hasUsage(usage)) yield { type: "usage", usage };
      yield* finish(result.finishReason, usage, result.response.id);
      return;
    }

    // 异常统一经事件交给调用者，禁用默认的原始异常打印。
    const result = streamText({ ...options, includeRawChunks: true, onError: () => {} });
    let latestUsage: UsageMetadata | undefined;
    let uncovered = false;
    for await (const event of result.fullStream) {
      if (event.type === "abort" || signal?.aborted) {
        yield* flush();
        yield { type: "abort" };
        return;
      }
      if (controlled) uncovered = outputAfterUsage(protocol, event, uncovered);
      if (event.type === "error") {
        if (failed) continue;
        yield* flush();
        failed = true;
        yield failure(event.error);
      } else if (event.type === "finish-step") {
        // 空步骤也已核验过，不能在 finish 时再拿补零的合计覆盖。
        latestUsage = toStreamUsageMetadata(
          event.usage, protocol, event.providerMetadata?.anthropic?.usage, event.finishReason, event.rawFinishReason,
          controlled, uncovered,
        );
        if (hasUsage(latestUsage)) yield { type: "usage", usage: latestUsage };
      } else if (event.type === "finish") {
        const response = await result.response;
        yield* finish(event.finishReason, latestUsage ?? (controlled ? {} : toUsageMetadata(event.totalUsage, protocol)), response.id);
        return;
      } else {
        yield* content(event);
      }
    }
    yield* finalize();
  } catch (error) {
    yield* flush();
    if (signal?.aborted) yield { type: "abort" };
    else yield failure(error);
  } finally {
    if (calls) await calls.close();
  }
}

function toRecord(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : { value };
}

function stringifyToolOutput(output: unknown): string {
  if (typeof output === "string") return output;
  return JSON.stringify(output);
}

/** Serializes a thrown value for events and transcripts: the original
 * diagnostic verbatim (no redaction), with the cause errno appended when the
 * message does not already carry it. Empty messages fall back to the HTTP
 * status, then the cause errno, then String(value). */
export function formatUnknownError(error: unknown): string {
  if (typeof error === "string") return error;
  const shape = error as
    | {
        message?: unknown;
        statusCode?: unknown;
        status?: unknown;
        cause?: { code?: unknown; cause?: unknown } | null;
      }
    | null
    | undefined;
  if (shape !== null && typeof shape === "object") {
    const message = typeof shape.message === "string" ? shape.message.trim() : "";
    const errno = causeErrno(shape.cause);
    if (message.length > 0) {
      return errno !== undefined && !message.includes(errno) ? `${message} (${errno})` : message;
    }
    const status = shape.statusCode ?? shape.status;
    if (typeof status === "number") return `HTTP ${status}`;
    if (errno !== undefined) return errno;
  }
  return String(error);
}

/** First errno found on the cause chain (capped at 3 hops). */
function causeErrno(cause: unknown): string | undefined {
  let hop = 0;
  while (cause !== null && typeof cause === "object" && hop < 3) {
    const code = (cause as { code?: unknown }).code;
    if (typeof code === "string" && code.length > 0) return code;
    cause = (cause as { cause?: unknown }).cause;
    hop += 1;
  }
  return undefined;
}

/** Formats a model-request failure without removing provider diagnostics. */
export function classifyModelRequestError(error: unknown): string {
  return formatUnknownError(error);
}

function toError(error: unknown): { message: string } {
  return { message: classifyModelRequestError(error) };
}

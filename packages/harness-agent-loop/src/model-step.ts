import type { Provider, ProviderModel, ToolSpec, TurnMetadata } from "@innocenceharness/harness-providers";
import { requestOverhead, type HarnessEventListener, type Message, type MessagePart } from "@innocenceharness/harness-session";
import { classifyModelRequestError, streamOneHarnessStep, type AttachmentResolver, type TraceAdapter } from "@innocenceharness/harness-ai-runtime";
import type { TurnUsage, StepUsage } from "./turn-usage";
import { modelForStep, type RequestPolicy } from "./request-policy";

interface ModelStep {
  parts: MessagePart[];
  metadata?: TurnMetadata;
  toolActivity?: boolean;
  aborted: boolean;
  error?: string;
}

interface ModelStepRequest {
  model?: ProviderModel;
  allowTools: boolean;
  inputImage?: boolean;
  usage: StepUsage;
  provider: Provider;
  system: string;
  messages: Message[];
  tools: ToolSpec[];
  signal?: AbortSignal;
  output?: ModelStepOutput;
  telemetry?: TraceAdapter;
  resolveAttachment?: AttachmentResolver;
}

/** 同一份原始片段供入账和实况使用。遇到完整调用先停在原位，等循环发出带
 *  执行编号的调用事件才继续。只按出现顺序前进，不依赖模型编号或结果时序。 */
export class ModelStepOutput {
  readonly parts: MessagePart[] = [];
  private readonly emit?: HarnessEventListener;
  private next = 0;

  constructor(emit?: HarnessEventListener) {
    this.emit = emit;
  }

  append(part: MessagePart): void {
    this.parts.push(part);
    this.publishText();
  }

  private publishText(): void {
    while (this.next < this.parts.length) {
      const part = this.parts[this.next]!;
      if (part.type === "toolCall") return;
      this.next++;
      if (part.type === "text") this.emit?.({ type: "token", text: part.text });
      if (part.type === "thinking") this.emit?.({ type: "thinking", text: part.text });
    }
  }

  afterCall(): void {
    if (this.parts[this.next]?.type === "toolCall") this.next++;
    this.publishText();
  }

  /** 未进入工具调度就中止时只补发已接收的文字，不发布未执行的调用。 */
  drain(): void {
    while (this.next < this.parts.length) this.afterCall();
  }
}

/** 旧提供方直接读取消息，剥离宿主关联字段，保留模型原编号以及同名的工具参数。 */
function legacyProviderHistory(messages: Message[], inputImage?: boolean): Message[] {
  return messages.map(({ role, parts }) => ({
    role,
    parts: parts.map((part): MessagePart => {
      if (inputImage === false && part.type === "attachment") {
        const representations = part.representations.filter((item) => item.kind !== "image");
        if (representations.length < part.representations.length) {
          return representations.length ? { ...part, representations }
            : { type: "text", text: `[Image attachment "${part.name}" omitted: image input is disabled.]` };
        }
      }
      if (part.type !== "toolCall" && part.type !== "toolResult") return part;
      const { invocationId: _invocationId, ...modelPart } = part;
      if (modelPart.type === "toolResult") delete modelPart.outcome;
      if (inputImage === false && modelPart.type === "toolResult") {
        delete modelPart.images;
        if (modelPart.previewRef?.mediaType?.startsWith("image/")) delete modelPart.previewRef;
      }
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
export async function runModelStep(request: ModelStepRequest): Promise<ModelStep> {
  const output = request.output ?? new ModelStepOutput();
  const model = request.model;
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
  const { parts } = output;

  if (!model) {
    try {
      const messages = legacyProviderHistory(request.messages, request.inputImage);
      request.signal?.throwIfAborted();
      // 旧式调用没有能核实缓存读取的终帧，实际派发仍按缺报计入覆盖。
      request.usage.onCacheReport({ status: "missing" });
      for await (const delta of request.provider.chat({
        system: request.system,
        messages,
        tools: request.tools,
        signal: request.signal,
      })) {
        if (delta.type === "text" || delta.type === "thinking") {
          if (delta.text) output.append({ type: delta.type, text: delta.text });
        } else if (delta.type === "toolCall" && request.allowTools) {
          output.append({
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
  let toolActivity = false;
  for await (const event of streamOneHarnessStep({
    model,
    system: request.system,
    messages: request.messages,
    tools: request.tools,
    signal: request.signal,
    resolveAttachment: request.resolveAttachment,
    onCacheReport: request.usage.onCacheReport,
  })) {
    switch (event.type) {
      case "text":
        if (event.text) output.append({ type: "text", text: event.text });
        break;
      case "reasoning":
        if (event.text) output.append({ type: "thinking", text: event.text });
        break;
      case "toolCall":
        toolActivity = true;
        if (!request.allowTools) break;
        output.append({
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
        toolActivity = true;
        // Tool definitions are schema-only. Result events have no execution
        // meaning at this boundary and cannot bypass the Harness executor.
        break;
    }
  }
  completeTrace(metadata, request.signal?.aborted === true, error);
  return { parts, metadata, toolActivity, aborted: request.signal?.aborted === true, ...(error ? { error } : {}) };
}

/**
 * Context compaction still accepts the legacy provider contract. When a model
 * carrier is present, adapt one controlled model step to that contract rather
 * than falling through to a handwritten transport.
 */
export function providerForCompaction(provider: Provider, policy: RequestPolicy, usage: TurnUsage, telemetry?: TraceAdapter): Provider {
  return {
    id: provider.id,
    async *chat(request) {
      const model = modelForStep(policy, request.messages, requestOverhead(request.system, request.tools));
      const observed = usage.beginStep();
      if (!model) {
        request.signal?.throwIfAborted();
        observed.onCacheReport({ status: "missing" });
        for await (const delta of provider.chat({ ...request, messages: legacyProviderHistory(request.messages) })) {
          if (delta.type === "usage") observed.reported = delta;
          yield delta;
        }
        return;
      }
      const step = await runModelStep({
        usage: observed,
        provider,
        model,
        allowTools: false,
        system: request.system,
        messages: request.messages,
        tools: request.tools,
        signal: request.signal,
        telemetry,
      });
      if (step.aborted) return;
      if (step.error) throw new Error(step.error);
      // 摘要会替换历史，截断、过滤、工具事件或缺失结束帧都不能视为完成。
      if (step.metadata?.finishReason !== "stop" || step.toolActivity) return;
      for (const part of step.parts) {
        if (part.type === "text") yield part;
      }
    },
  };
}

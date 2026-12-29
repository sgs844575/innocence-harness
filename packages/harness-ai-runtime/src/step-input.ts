import { DEFAULT_IMAGE_TOKENS, estimateTokens } from "@innocenceharness/harness-context-meter";
import type { Message, ProviderModel, ToolSpec } from "@innocenceharness/harness-providers";
import type { SharedV3ProviderOptions } from "@ai-sdk/provider";
import type { ModelMessage } from "ai";
import { toSdkMessages, type AttachmentResolver } from "./message-mapping";
import { modelProtocolOf, toSdkRequestOptions } from "./request-options";
import { withCacheBreakpoints } from "./step-cache";
import { toSdkTools } from "./tool-mapping";
import { requestModel } from "./step-model";
import type { ModelCalls } from "./model-calls";

interface ModelInput {
  model: ProviderModel;
  system?: string;
  messages: readonly Message[];
  tools?: readonly ToolSpec[];
  signal?: AbortSignal;
  maxRetries?: number;
  resolveAttachment?: AttachmentResolver;
}

/** 已知安全的本地错误，禁止在这里拼入请求或模型返回的内容。 */
export class ModelInputError extends Error {}

export function supportsText(model: ProviderModel): boolean {
  return model.capabilities?.inputText !== false && model.capabilities?.outputText !== false;
}

/** 保留历史证据，但不向不支持工具的模型发送协议级工具消息。 */
function asTextHistory(message: ModelMessage): ModelMessage {
  if (message.role === "assistant" && Array.isArray(message.content)) {
    return {
      ...message,
      content: message.content.map((part) => part.type === "tool-call" ? {
        type: "text", text: `[Previous tool call ${part.toolName} (${part.toolCallId})]\n${JSON.stringify(part.input)}`,
      } : part),
    };
  }
  if (message.role === "tool") {
    return {
      role: "user",
      content: message.content.flatMap((part) => {
        if (part.type !== "tool-result") return [];
        const output = part.output;
        const text = output.type === "text" || output.type === "error-text" ? output.value : JSON.stringify(output);
        return [{ type: "text" as const, text: `[Previous tool result ${part.toolName} (${part.toolCallId})]\n${text}` }];
      }),
    };
  }
  return message;
}

/** 不支持独立系统通道时，指令仍位于所有对话内容之前。 */
function prependInstructions(messages: ModelMessage[], system: string): ModelMessage[] {
  const first = messages[0];
  if (first?.role !== "user") return [{ role: "user", content: system }, ...messages];
  const prefix = system + "\n\n";
  const content = typeof first.content === "string"
    ? prefix + first.content
    : [{ type: "text" as const, text: prefix }, ...first.content];
  return [{ ...first, content }, ...messages.slice(1)];
}

function inputTokens(messages: ModelMessage[], tools: readonly ToolSpec[], system: string, estimates: number[]): number {
  let total = estimateTokens(system);
  let images = 0;
  for (const tool of tools) total += estimateTokens(tool.description + JSON.stringify(tool.parameters));
  for (const message of messages) {
    if (typeof message.content === "string") {
      total += estimateTokens(message.content);
      continue;
    }
    for (const part of message.content) {
      if (part.type === "text") total += estimateTokens(part.text);
      if (part.type === "image") images++;
      if (part.type === "tool-call") total += estimateTokens(part.toolName + JSON.stringify(part.input));
      if (part.type === "tool-result") {
        const output = part.output;
        total += estimateTokens(output.type === "text" || output.type === "error-text" ? output.value : JSON.stringify(output));
      }
    }
  }
  // 实际送出的图片数可能比解析器返回的估值更多（如早期工具直接内联的图）。
  return total + estimates.reduce((sum, value) => sum + value, 0) + Math.max(0, images - estimates.length) * DEFAULT_IMAGE_TOKENS;
}

/** 请求进入接口前再次估算，涵盖提取后的附件文本及结构化要求；不改模型实例。 */
function limitedModel(model: ProviderModel, messages: ModelMessage[], tools: readonly ToolSpec[], system: string, images: number[]) {
  const options = model.requestOptions;
  if (!options || (options.maxInput === undefined && options.contextWindow === undefined)) return model;
  const input = inputTokens(messages, tools, system, images);
  if (options.maxInput !== undefined && input > options.maxInput) throw new ModelInputError("Model input limit exceeded");
  if (options.contextWindow === undefined) return model;
  const remaining = options.contextWindow - input;
  if (remaining <= 0) throw new ModelInputError("Model context window exhausted");
  const maxTokens = Math.min(remaining, options.maxTokens ?? remaining);
  return { ...model, requestOptions: { ...options, maxTokens } };
}

export async function prepareModelInput(input: ModelInput, structured = false, calls?: ModelCalls) {
  const { model, resolveAttachment } = input;
  if (!supportsText(model)) throw new ModelInputError("This model does not support text input and output");
  const image = model.capabilities?.inputImage;
  const allowTools = model.capabilities?.tools !== false;
  const tools = allowTools ? input.tools ?? [] : [];
  const imageTokens: number[] = [];
  const resolve: AttachmentResolver | undefined = resolveAttachment && (async (...args) => {
    const pieces = await resolveAttachment(...args);
    let resolved = pieces.filter((piece) => piece.type === "image").length;
    if (image !== false && resolved) {
      for (const rep of args[0].representations) {
        if (rep.kind !== "image" || !resolved) continue;
        resolved--;
        const tokens = rep.content.estimatedTokens;
        if (tokens && Number.isSafeInteger(tokens) && tokens > 0) imageTokens.push(tokens);
      }
    }
    return pieces;
  });
  let messages = await toSdkMessages(input.messages, resolve, typeof image === "boolean" ? image : undefined);
  if (!allowTools) messages = messages.map(asTextHistory);
  let system = input.system;
  if (model.capabilities?.systemMessage === false) {
    if (system) messages = prependInstructions(messages, system);
    system = undefined;
  }
  const current = limitedModel(model, messages, tools, system ?? "", imageTokens);
  const cache: SharedV3ProviderOptions = { anthropic: { cacheControl: { type: "ephemeral" } } };
  const cacheEnabled = !structured && modelProtocolOf(model) === "anthropic";
  return {
    model: requestModel(model, structured, calls),
    ...toSdkRequestOptions(current),
    ...(system !== undefined ? {
      system: cacheEnabled ? [{ role: "system" as const, content: system, providerOptions: cache }] : system,
    } : {}),
    messages: cacheEnabled ? withCacheBreakpoints(messages, cache) : messages,
    ...(allowTools && input.tools ? { tools: toSdkTools(tools, cacheEnabled ? { lastToolProviderOptions: cache } : undefined) } : {}),
    abortSignal: input.signal,
    ...(input.maxRetries !== undefined ? { maxRetries: input.maxRetries } : {}),
  };
}

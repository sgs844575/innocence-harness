import type { ProviderProtocol } from "./model-factory";

type Fields = Record<string, unknown>;

const mediaTypes = new Set([
  "audio", "image", "video", "file", "output_audio", "output_image", "output_video",
  "image_generation_call", "response.audio.delta", "response.output_audio.delta",
  "response.image_generation_call.partial_image",
]);

function fields(value: unknown): Fields | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Fields : undefined;
}

function some(value: unknown, matches: (item: Fields) => boolean): boolean {
  return Array.isArray(value) && value.some((item) => {
    const data = fields(item);
    return data && matches(data);
  });
}

function mediaPart(part: Fields): boolean {
  return (typeof part.type === "string" && mediaTypes.has(part.type)) ||
    part.inlineData != null || part.inline_data != null || part.fileData != null;
}

function mediaMessage(value: unknown): boolean {
  const msg = fields(value);
  return !!msg && (mediaPart(msg) || msg.audio != null || msg.video != null ||
    (Array.isArray(msg.images) && msg.images.length > 0) || some(msg.content, mediaPart) || some(msg.parts, mediaPart));
}

/** 仅检查已解码的协议输出位置。部分接口会在转换为通用片段时忽略媒体字段。
 * 不遍历文本、结构化结果和工具参数，避免把用户数据中的同名属性误判为媒体。 */
export function hasMediaOutput(raw: unknown): boolean {
  const data = fields(raw);
  if (!data) return false;
  return mediaPart(data) || mediaMessage(data.item) || mediaMessage(data.part) ||
    mediaMessage(data.content_block) || some(data.content, mediaPart) ||
    some(data.choices, (choice) => mediaMessage(choice.message) || mediaMessage(choice.delta)) ||
    some(data.candidates, (candidate) => mediaMessage(candidate.content)) ||
    some(data.output, mediaMessage) || some(fields(data.response)?.output, mediaMessage);
}

function present(value: unknown): boolean {
  if (typeof value === "string" || Array.isArray(value)) return value.length > 0;
  return value != null;
}

function chatOutput(value: unknown): boolean {
  const delta = fields(value);
  return !!delta && (present(delta.content) || present(delta.reasoning_content) || present(delta.reasoning) ||
    present(delta.tool_calls) || present(delta.function_call) || present(delta.refusal) || mediaMessage(delta));
}

/** 仅跟踪原始帧。工具转换后可能在流结束时补发，不能据此判定在用量之后产生了新内容。 */
export function outputAfterUsage(
  protocol: ProviderProtocol | undefined, part: { type: string; rawValue?: unknown }, previous: boolean,
  metric: "output" | "cache" = "output",
): boolean {
  if (protocol !== "openai" && protocol !== "openai-compatible" && protocol !== "google") return previous;
  // 原始帧先于解析结果发出。解析出错时，适配器会丢弃该帧并沿用更早的计数。
  if (part.type === "error") return true;
  if (part.type !== "raw") return previous;
  const frame = fields(part.rawValue);
  if (!frame) return previous;
  if (protocol !== "google") {
    // 同一帧内的统计覆盖本帧内容，也接受终止原因之后的独立用量帧。
    const usage = fields(frame.usage);
    // 缓存只要求同一帧的输入与读取，输出缺失不影响这两个数字的完整性。
    if (metric === "cache"
      ? typeof usage?.prompt_tokens === "number" && typeof fields(usage.prompt_tokens_details)?.cached_tokens === "number"
      : typeof usage?.completion_tokens === "number") return false;
    return previous || some(frame.choices, (choice) => chatOutput(choice.delta) || chatOutput(choice.message));
  }
  const usage = fields(frame.usageMetadata);
  if (metric === "cache"
    ? typeof usage?.promptTokenCount === "number" && typeof usage.cachedContentTokenCount === "number"
    : typeof usage?.candidatesTokenCount === "number") return false;
  return previous || some(frame.candidates, (candidate) => some(fields(candidate.content)?.parts, (item) =>
    present(item.text) || item.functionCall != null || item.toolCall != null || item.toolResponse != null ||
    item.executableCode != null || item.codeExecutionResult != null || mediaPart(item)));
}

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

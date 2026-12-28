import { DEFAULT_IMAGE_TOKENS, estimateTokens as textTokens } from "@innocenceharness/harness-context-meter";
import type { ToolSpec } from "@innocenceharness/harness-providers";
import type { Message } from "./types";

/** 窗口、输入上限和输出上限相互独立。思考开启时还须给最终回复留出空间。 */
export interface RequestLimits {
  contextWindow?: number;
  maxInput?: number;
  maxOutput?: number;
  reasoningTokenBudget?: number;
  inputImage?: boolean;
}

export function positiveLimit(value?: number): number | undefined {
  return value !== undefined && Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

export function inputLimit(limits: RequestLimits, reserveForReply = false): number {
  const window = positiveLimit(limits.contextWindow);
  const maxInput = positiveLimit(limits.maxInput) ?? Infinity;
  if (window === undefined) return maxInput;
  const thinking = positiveLimit(limits.reasoningTokenBudget) ?? 0;
  // 思考和正文共享输出上限。分段摘要须在思考预算之外另留正文空间。
  const reply = reserveForReply ? Math.min(16_384, Math.ceil(window * 0.15)) : 1;
  const reserve = Math.min(thinking + reply, positiveLimit(limits.maxOutput) ?? Infinity);
  return Math.min(maxInput, window - Math.max(thinking + 1, reserve));
}

export function requestOverhead(system: string, tools: readonly ToolSpec[]): number {
  let total = textTokens(system);
  for (const tool of tools) total += textTokens(tool.description + JSON.stringify(tool.parameters));
  return total;
}

/** 第一遍按消息原文和附件的估值决定是否需要压缩。实际转换后由请求适配层再校验。 */
export function estimateMessageTokens(message: Message, inputImage = true): number {
  let total = 0;
  for (const part of message.parts) {
    switch (part.type) {
      case "text":
        total += textTokens(part.text);
        break;
      case "toolCall":
        total += textTokens(part.toolName + JSON.stringify(part.args));
        break;
      case "toolResult":
        total += textTokens(part.content);
        if (!inputImage && ((typeof part.previewRef?.mediaType === "string" && part.previewRef.mediaType.startsWith("image/")) ||
            (!part.previewRef && part.images?.length))) {
          total += textTokens(`[Image from tool call ${part.toolCallId} omitted: image input is disabled.]`);
        } else if (part.previewRef) {
          total += positiveLimit(part.previewRef.estimatedTokens) ??
            (part.previewRef.mediaType?.startsWith("image/") ? DEFAULT_IMAGE_TOKENS : 0);
        } else {
          total += DEFAULT_IMAGE_TOKENS * (part.images?.length ?? 0);
        }
        break;
      case "attachment":
        for (const item of part.representations) {
          if (!inputImage && item.kind === "image") {
            total += textTokens(`[Image attachment "${part.name}" omitted: image input is disabled.]`);
          } else {
            total += positiveLimit(item.content.estimatedTokens) ??
              (item.kind === "text" ? Math.ceil(item.content.byteLength / 4) : DEFAULT_IMAGE_TOKENS);
          }
        }
        break;
    }
  }
  return total;
}

export function estimateInputTokens(messages: readonly Message[], inputImage = true): number {
  return messages.reduce((total, message) => total + estimateMessageTokens(message, inputImage), 0);
}

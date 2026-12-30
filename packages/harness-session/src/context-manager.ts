import type { Provider } from "@innocenceharness/harness-providers";
import { estimateTokens as textTokens } from "@innocenceharness/harness-context-meter";
import { estimateInputTokens, estimateMessageTokens, inputLimit, type RequestLimits } from "./request-budget";
import { isPlainText, toTranscript, type Message } from "./types";

export const SUMMARIZE_SYSTEM_PROMPT =
  "Summarize the conversation concisely, preserving task goals, decisions, " +
  "completed tool operations and key results, and unfinished work. " +
  "Return only the summary, without an introduction.";

/**
 * English disclosure appended to the compacted head message. Three semantics
 * carried together: the summary is a condensed account rather than the full
 * transcript (completeness), the turns past the split were kept verbatim
 * (partial-compaction boundary), and file references quoted from the
 * condensed portion may be stale and must be re-read before use.
 */
export const COMPACTION_DISCLOSURE =
  "Note: the earlier turns were condensed into this summary. It preserves " +
  "decisions and conclusions, but specific numbers, file states, and line " +
  "references may be stale; re-verify them against the files before relying " +
  "on them, and when quoting pre-compaction material, state that it comes " +
  "from the summary. Turns kept after the compaction boundary are verbatim " +
  "and unaffected.";

export interface CompactionOptions extends RequestLimits {
  /** Token estimate above this triggers compaction. Default 48000. */
  maxContextTokens: number;
  /** Recent messages kept verbatim when the request fits. Default 6. */
  keepRecent: number;
}

export const DEFAULT_COMPACTION: CompactionOptions = {
  maxContextTokens: 48_000,
  keepRecent: 6,
};

/** 序列化内容按约 4 字符一个 token 粗估。工具图像只存引用，需另计其像素估值。 */
export function estimateTokens(messages: Message[]): number {
  let images = 0;
  const history = messages.map(message => ({
    ...message,
    parts: message.parts.map(part => {
      if (part.type !== "toolResult") return part;
      const imageTokens = part.previewRef?.estimatedTokens ?? 0;
      if (Number.isSafeInteger(imageTokens) && imageTokens > 0) images += imageTokens;
      // 旧估值不含展示终态。仅略过结果自身的字段，工具参数等原文仍按原方式计入。
      return part.outcome === undefined ? part : { ...part, outcome: undefined };
    }),
  }));
  return Math.ceil(JSON.stringify(history).length / 4) + images;
}

/**
 * Chooses the split index: everything before it may be compacted, the tail is
 * kept verbatim. The split must land on a plain user text message so that
 * toolCall/toolResult pairing is never broken. Returns 0 when no safe split
 * exists (history too short).
 */
export function findSplitIndex(messages: Message[], keepRecent: number): number {
  const maxSplit = messages.length - Math.max(1, keepRecent);
  for (let i = maxSplit; i > 0; i--) {
    if (isPlainText(messages[i])) return i;
  }
  return 0;
}

const summaryText = (summary: string) => `[此前对话已压缩为摘要]\n${summary}\n\n${COMPACTION_DISCLOSURE}`;

/** 从完整字符边界取出可容纳的前缀，不让辅助请求本身超出模型上限。 */
function chunkEnd(text: string, start: number, budget: number): number {
  let lo = start;
  let hi = Math.min(text.length, start + budget * 8);
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (textTokens(text.slice(start, mid)) > budget) hi = mid - 1;
    else lo = mid;
  }
  if (lo < text.length && /[\uD800-\uDBFF]/.test(text[lo - 1]!)) lo--;
  return lo;
}

/** 历史可来自更大窗口的旧模型。分段顺序携带摘要，整段成功后才替换历史。 */
async function summarize(transcript: string, provider: Provider, limit: number, signal?: AbortSignal): Promise<string> {
  const capacity = limit - textTokens(SUMMARIZE_SYSTEM_PROMPT);
  let offset = 0;
  let summary = "";
  while (offset < transcript.length) {
    if (signal?.aborted) return "";
    const prefix = summary ? `Earlier summary:\n${summary}\n\nNext part:\n` : "";
    const remaining = capacity - textTokens(prefix);
    if (remaining <= 0) return "";
    const end = Number.isFinite(remaining) ? chunkEnd(transcript, offset, remaining) : transcript.length;
    if (end <= offset) return "";
    const text = prefix + transcript.slice(offset, end);
    let next = "";
    let toolCall = false;
    for await (const delta of provider.chat({
      system: SUMMARIZE_SYSTEM_PROMPT,
      messages: [{ role: "user", parts: [{ type: "text", text }] }],
      tools: [],
      signal,
    })) {
      if (delta.type === "text") next += delta.text;
      if (delta.type === "toolCall") toolCall = true;
    }
    if (signal?.aborted || toolCall || !next.trim()) return "";
    if (end < transcript.length && textTokens(next) >= textTokens(text)) return "";
    summary = next;
    offset = end;
  }
  return summary;
}

export class ContextManager {
  readonly options: CompactionOptions;

  constructor(options: Partial<CompactionOptions> = {}) {
    this.options = { ...DEFAULT_COMPACTION, ...options };
  }

  needsCompaction(messages: Message[], overheadTokens = 0, limits: RequestLimits = this.options): boolean {
    const budget = inputLimit(limits, true);
    return Number.isFinite(budget)
      ? estimateInputTokens(messages, limits.inputImage) > Math.max(1, budget - Math.max(0, overheadTokens)) * 0.8
      : estimateTokens(messages) > this.options.maxContextTokens;
  }

  /**
   * Compacts history in place when over threshold. Returns true when a
   * compaction happened. When under threshold (or no safe split), no-op.
   */
  async maybeCompact(
    messages: Message[],
    provider: Provider,
    signal?: AbortSignal,
    overheadTokens = 0,
    requestLimits?: RequestLimits,
  ): Promise<boolean> {
    const limits = requestLimits ?? this.options;
    if (!this.needsCompaction(messages, overheadTokens, limits)) return false;
    const replyLimit = inputLimit(limits, true);
    const budget = replyLimit - Math.max(0, overheadTokens);
    // 仅旧版压缩提示（未携带请求限制）的会话沿用软阈值。
    const hardLimit = requestLimits || limits.maxInput !== undefined ? inputLimit(limits) : Infinity;
    const available = hardLimit - Math.max(0, overheadTokens);
    let split = findSplitIndex(messages, this.options.keepRecent);
    if (Number.isFinite(budget)) {
      const target = budget * 0.5 - Math.min(4096, budget * 0.1);
      // 从后向前线性计算后缀。只有硬上限无法满足时才放宽保留条数。
      const mustCompact = estimateInputTokens(messages, limits.inputImage) > available;
      const maxTail = available - textTokens(summaryText("")) - 1;
      let tail = 0;
      let chosen = 0;
      for (let i = messages.length - 1; i > 0; i--) {
        tail += estimateMessageTokens(messages[i], limits.inputImage);
        if (tail > maxTail) break;
        // 硬上限下也能完整保留带附件的用户提问，工具结果必须跟随原调用。
        const message = messages[i];
        const keepWithFiles = mustCompact && message.role === "user" && message.parts.length > 0 &&
          message.parts.every((part) => part.type === "text" || part.type === "attachment");
        if ((!keepWithFiles && !isPlainText(message)) || (!mustCompact && i > split)) continue;
        if (!chosen || (i <= split && chosen > split) || tail <= target) chosen = i;
      }
      split = chosen;
    }
    if (split <= 0) return false;

    // 摘要使用自己的系统提示词，不重复扣除主请求的系统和工具开销。
    const summaryLimit = Number.isFinite(hardLimit) ? replyLimit : Infinity;
    const summary = await summarize(toTranscript(messages.slice(0, split)), provider, summaryLimit, signal);
    if (!summary || signal?.aborted) return false;

    const summaryMessage: Message = {
      role: "user",
      parts: [{ type: "text", text: summaryText(summary) }],
    };
    const next = [summaryMessage, ...messages.slice(split)];
    if (Number.isFinite(budget)) {
      const size = estimateInputTokens(next, limits.inputImage);
      if (size > available || size >= estimateInputTokens(messages, limits.inputImage)) return false;
    }
    messages.length = 0;
    messages.push(...next);
    return true;
  }
}

// Transcript hydration responsibility of the session facade: restores message
// bodies from a session's JSONL transcript into its record — including the
// corrupt-transcript self-heal (NUL-filled files move aside with a visible
// notice), tool-result merging into the preceding assistant message and the
// per-turn assistant coalescing that keeps reloaded rounds as one bubble.
// Pure record transformation: file placement and index persistence are
// injected so the module stays free of store wiring.
import fs from "node:fs";
import { decodeTranscript } from "@innocenceharness/harness-electron";
import { isContentRef } from "@innocenceharness/harness-session";
import type { SessionRecord } from "./sessionIndexStore";
import {
  messageText,
  type ChatContextUsageSnapshot,
  type ChatMessage,
  type MessagePart,
} from "../shared/ipc";

export interface HydrateOptions {
  /** Transcript path for this session; null = no persistence dir (empty store). */
  transcriptFile: string | null;
  /** Persists the index (called when hydration repairs the stored count). */
  persistIndex(): void;
}

/** Defensive mapping of one untyped transcript part onto the shared
 *  MessagePart union; anything malformed or unknown maps to null and is
 *  dropped. Tool and thinking parts survive hydration so restored
 *  transcripts match the live stream's structured view; attachment parts
 *  survive too (shape-validated like the transcript codec — a malformed
 *  attachment degrades to a dropped part, never a fabricated one). */
function toMessagePart(p: unknown): MessagePart | null {
  if (typeof p !== "object" || p === null) return null;
  const t = (p as { type?: unknown }).type;
  if (t === "text" && typeof (p as { text?: unknown }).text === "string")
    return { type: "text", text: (p as { text: string }).text };
  if (t === "thinking" && typeof (p as { text?: unknown }).text === "string")
    return { type: "thinking", text: (p as { text: string }).text };
  if (t === "toolCall")
    return {
      type: "toolCall",
      id: String((p as { id?: unknown }).id ?? ""),
      toolName: String((p as { toolName?: unknown }).toolName ?? ""),
      args: ((p as { args?: unknown }).args ?? {}) as Record<string, unknown>,
    };
  if (t === "toolResult") {
    const part = p as { toolCallId?: unknown; content?: unknown; isError?: unknown; previewRef?: unknown };
    return {
      type: "toolResult",
      toolCallId: String(part.toolCallId ?? ""),
      content: String(part.content ?? ""),
      isError: part.isError === true,
      ...(isContentRef(part.previewRef) ? { previewRef: part.previewRef } : {}),
    };
  }
  if (t === "attachment") {
    const part = p as { name?: unknown; source?: unknown; representations?: unknown };
    if (typeof part.name !== "string" || part.name.length === 0) return null;
    if (!isContentRef(part.source) || !Array.isArray(part.representations)) return null;
    const representations = part.representations.flatMap((rep) => {
      if (typeof rep !== "object" || rep === null) return [];
      const r = rep as { kind?: unknown; content?: unknown; page?: unknown };
      if ((r.kind !== "text" && r.kind !== "image") || !isContentRef(r.content)) return [];
      const kind = r.kind as "text" | "image";
      return [{ kind, content: r.content, ...(typeof r.page === "number" ? { page: r.page } : {}) }];
    });
    return {
      type: "attachment",
      name: part.name,
      source: part.source,
      representations,
    };
  }
  return null;
}

/** Reminders middleware 注入段信封（<system-reminder>…</system-reminder>）：
 *  组合后的用户轮会在原文之后追加这些注入 text part——它们属于请求组装，
 *  不是用户输入，回放历史时必须剥掉（否则重开应用会把提示词暴露在气泡里）。 */
function isInjectedReminderText(part: MessagePart): boolean {
  return part.type === "text" && part.text.trimStart().startsWith("<system-reminder>");
}

/** 用户消息只保留真实输入：首个非注入 text part 之后的 text 都是中间件
 *  追加的注入（提醒/上下文注入），全部丢弃；非 text part（如附件/未知保留段）
 *  原样保留。 */
function stripUserInjections(parts: MessagePart[]): MessagePart[] {
  let seenUserText = false;
  return parts.filter((part) => {
    if (part.type !== "text") return true;
    if (seenUserText || isInjectedReminderText(part)) return false;
    seenUserText = true;
    return true;
  });
}

/** Restores message bodies from the session's JSONL transcript, if any. */
export function hydrateSessionMessages(record: SessionRecord, options: HydrateOptions): void {
  record.messagesLoaded = true;
  const indexedMessageCount = record.messageCount;
  const file = options.transcriptFile;
  if (!file) return;
  let raw: string;
  try {
    raw = fs.readFileSync(file, "utf8");
  } catch {
    return; // No transcript yet (created but never chatted in).
  }
  const decoded = decodeTranscript(raw, { includeUsageOnlyReplies: true });
  // 计量快照与消息历史相互独立：转录里有 context-usage 行就回填（last-wins，
  // 深拷贝切断与解码产物的别名），即使历史为空/中断也供查询面回放。
  if (decoded.contextUsage) {
    const usage: ChatContextUsageSnapshot = {
      ...decoded.contextUsage,
      breakdown: { ...decoded.contextUsage.breakdown },
      cache: { ...decoded.contextUsage.cache },
    };
    record.contextUsage = usage;
  }
  const history = decoded.history.length > 0 ? decoded.history : null;
  let at = record.createdAt;
  const parsedAt = Date.parse(decoded.lastAt ?? "");
  if (!Number.isNaN(parsedAt)) at = parsedAt;
  if (!history) {
    // 空文件 = 从未聊过；有可解析记录但没有完整 assistant 轮次 = 中断写入，
    // 保持空消息（不是文件损坏）。只有有内容且零条记录能解析时，才判损坏。
    if (raw.trim().length === 0 || decoded.validRecords > 0) {
      record.messages = [];
      record.messageCount = 0;
      if (indexedMessageCount !== 0) options.persistIndex();
      return;
    }
    // 有内容但一行都解不开 = 损坏（如断电后的全 NUL 文件：目录项还在、
    // 数据块清零）。把坏文件移开自愈，注入一条可见告知。
    try {
      fs.renameSync(file, `${file}.corrupt-${Date.now()}`);
    } catch {
      // 移不开就原地保留，下次仍走告知路径。
    }
    record.messages = [
      {
        id: "msg_corrupt_notice",
        role: "assistant",
        parts: [
          {
            type: "text",
            text: "> ⚠️ 会话记录损坏（上次写入中断），历史消息无法恢复；已将损坏的记录文件移开，继续对话不受影响。",
          },
        ],
        createdAt: at,
      },
    ];
    record.messageCount = record.messages.length;
    options.persistIndex();
    return;
  }
  const messages: ChatMessage[] = [];
  let turnStart = 0;
  let nextId = 0;
  for (const [index, m] of history.entries()) {
    // 分叉复制的历史不带完成记录。先记下当前轮的输出起点，跳过未知块也不会丢掉边界。
    if (decoded.mainTurnStarts.has(index)) turnStart = messages.length;
    const role = (m as { role?: unknown }).role;
    if (role !== "user" && role !== "assistant") continue;
    // 只保留有效内容。没有生成内容但有用量的助手轮仍按原完成记录计费。
    let mapped = (
      Array.isArray((m as { parts?: unknown }).parts)
        ? ((m as { parts?: unknown[] }).parts ?? []).map(toMessagePart)
        : []
    ).filter((x): x is MessagePart => x !== null);
    if (mapped.length === 0 && !(role === "assistant" && m.completion?.usage)) continue;
    if (role === "user") mapped = stripUserInjections(mapped);
    const prev = messages.length > turnStart ? messages.at(-1) : undefined;
    // Tool results are persisted as their own textless user turn (the loop
    // loop.ts pushes { role: "user", parts: resultParts }), while the live
    // stream appends them to the assistant message — the shape pairTools
    // expects. Merge such turns into the preceding assistant message; only a
    // textless user turn with no assistant predecessor stays standalone.
    // Attachment-only user turns are real turns (规格 §11), never tool
    // results — they stay standalone bubbles so the strip renders on them.
    if (
      role === "user" &&
      prev?.role === "assistant" &&
      !mapped.some((p) => p.type === "text" || p.type === "attachment")
    ) {
      prev.parts.push(...mapped);
      continue;
    }
    // 沿用工具结果合并后、助手块归并前的编号，保持后续消息 ID 稳定。
    const id = `msg_restored_${nextId++}`;
    if (role === "assistant" && prev?.role === "assistant" && !prev.completion) {
      prev.parts.push(...mapped);
      if (m.completion) prev.completion = m.completion;
      continue;
    }
    messages.push({
      id,
      role,
      parts: mapped,
      createdAt: at,
      ...(role === "assistant" && m.completion ? { completion: m.completion } : {}),
    });
  }
  record.messages = messages;
  record.messageCount = messages.length;
  let indexDirty = record.messageCount !== indexedMessageCount;
  // 索引丢失后由扫描重建的老会话（默认标题）：按首条用户消息重题，与
  // appendSessionMessage 的实时改题同规则——标题不因索引丢失而退化为占位。
  if (record.title === "新会话") {
    const firstUser = record.messages.find((m) => m.role === "user");
    const text = firstUser ? messageText(firstUser.parts).split("\n")[0].slice(0, 24) : "";
    if (text) {
      record.title = text;
      indexDirty = true;
    }
  }
  if (indexDirty) options.persistIndex();
}

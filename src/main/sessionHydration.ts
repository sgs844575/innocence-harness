// Transcript hydration responsibility of the session facade: restores message
// bodies from a session's JSONL transcript into its record — including the
// corrupt-transcript self-heal (NUL-filled files move aside with a visible
// notice), tool-result merging into the preceding assistant message and the
// per-turn assistant coalescing that keeps reloaded rounds as one bubble.
// Pure record transformation: file placement and index persistence are
// injected so the module stays free of store wiring.
import fs from "node:fs";
import { decodeTranscript, type SessionMetaRecord } from "@innocenceharness/harness-electron";
import { isContentRef, validToolOutcome } from "@innocenceharness/harness-session";
import type { SessionRecord } from "./sessionIndexStore";
import { bindPromptTurn, bindSessionTurn } from "./sessionTurnIdentity";
import { validToolId } from "../shared/toolIdentity";
import { hasLiveToolFields, snapshotToolParts } from "../shared/toolPairing";
import {
  messageText,
  type ChatMessage,
  type MessagePart,
} from "../shared/ipc";

export interface HydrateOptions {
  /** Transcript path for this session; null = no persistence dir (empty store). */
  transcriptFile: string | null;
  /** Persists the index (called when hydration repairs the stored count). */
  persistIndex(): void;
  /** 发布首批消息前用已解码的完整头部核实索引，失败时允许原地重试。 */
  verifyHeader?(header: SessionMetaRecord | undefined): void;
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
  const { invocationId } = p as { invocationId?: unknown };
  // 无编号的旧记录可按顺序配对。显式坏编号保留为空串，禁止误走旧记录的配对逻辑。
  const instance = invocationId === undefined ? {} : {
    invocationId: validToolId(invocationId) ? invocationId : "",
  };
  if (t === "toolCall") {
    const { id } = p as { id?: unknown };
    return {
      type: "toolCall",
      id: validToolId(id) ? id : "",
      ...instance,
      toolName: String((p as { toolName?: unknown }).toolName ?? ""),
      args: ((p as { args?: unknown }).args ?? {}) as Record<string, unknown>,
    };
  }
  if (t === "toolResult") {
    const part = p as { toolCallId?: unknown; content?: unknown; isError?: unknown; previewRef?: unknown; outcome?: unknown };
    return {
      type: "toolResult",
      toolCallId: validToolId(part.toolCallId) ? part.toolCallId : "",
      ...instance,
      content: String(part.content ?? ""),
      isError: part.isError === true,
      ...(validToolOutcome(part.outcome, part.isError) && { outcome: part.outcome }),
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

function unavailable(): Error {
  return new Error("Session history unavailable");
}

/** 只有读取并完成投影后才发布缓存，暂时读不到文件时允许原地重试。 */
export function hydrateSessionMessages(record: SessionRecord, options: HydrateOptions): void {
  const file = options.transcriptFile;
  if (!file) {
    if (record.file || record.messageCount > 0) throw unavailable();
    record.messagesLoaded = true;
    return;
  }
  let raw: string;
  try {
    raw = fs.readFileSync(file, "utf8");
    // 读取过程中仍在追加或只读到首行片段时，不得把整份转录当作损坏文件移走。
    if (Buffer.byteLength(raw) < fs.statSync(file).size) throw unavailable();
  } catch {
    // 已登记的文件在替换期间也可能短暂不存在，不能用空历史覆盖。
    throw unavailable();
  }
  if (!raw.trim() && (record.messageCount > 0 || record.verified?.size)) throw unavailable();
  const decoded = decodeTranscript(raw, { includeUsageOnlyReplies: true, includeCacheHistory: true });
  // 校验之后发生短读时，完整头部也不能证明后面的消息已经读全。
  if (decoded.validRecords && record.verified && Buffer.byteLength(raw) < record.verified.size) throw unavailable();
  const history = decoded.history.length > 0 ? decoded.history : null;
  if (!history && record.messageCount > 0 && decoded.meta &&
      raw.split("\n").filter((line) => line.trim()).length > decoded.validRecords) {
    throw unavailable();
  }
  if (decoded.validRecords && record.verified && options.verifyHeader) {
    // 在按标题及创建时间投影消息前核对。末行残缺或编码不明时由存储层重新核读。
    options.verifyHeader(raw.endsWith("\n") && !raw.includes("\uFFFD") ? decoded.meta : undefined);
  }
  function publish(messages: ChatMessage[], repairIndex = false): void {
    const dirty = repairIndex || record.messageCount !== messages.length;
    // 即使是没有消息的中断轮次，也要恢复独立的计量快照。
    if (decoded.contextUsage) {
      record.contextUsage = {
        ...decoded.contextUsage,
        breakdown: { ...decoded.contextUsage.breakdown },
        cache: { ...decoded.contextUsage.cache },
      };
    }
    record.messages = messages;
    record.messageCount = messages.length;
    record.messagesLoaded = true;
    if (dirty) options.persistIndex();
  }
  let at = record.createdAt;
  const parsedAt = Date.parse(decoded.lastAt ?? "");
  if (!Number.isNaN(parsedAt)) at = parsedAt;
  if (!history) {
    // 空文件 = 从未聊过；有可解析记录但没有完整 assistant 轮次 = 中断写入，
    // 保持空消息（不是文件损坏）。只有有内容且零条记录能解析时，才判损坏。
    if (raw.trim().length === 0 || decoded.validRecords > 0) {
      return publish([]);
    }
    // 有内容但一行都解不开 = 损坏（如断电后的全 NUL 文件：目录项还在、
    // 数据块清零）。把坏文件移开自愈，注入一条可见告知。
    try {
      fs.renameSync(file, `${file}.corrupt-${Date.now()}`);
    } catch {
      throw unavailable();
    }
    return publish([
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
    ], true);
  }
  const messages = projectSessionHistory(decoded, at);
  let retitled = false;
  // 索引丢失后由扫描重建的老会话（默认标题）：按首条用户消息重题，与
  // appendSessionMessage 的实时改题同规则——标题不因索引丢失而退化为占位。
  if (record.title === "新会话") {
    const firstUser = messages.find((m) => m.role === "user");
    const text = firstUser ? messageText(firstUser.parts).split("\n")[0].slice(0, 24) : "";
    if (text) {
      record.title = text;
      retitled = true;
    }
  }
  publish(messages, retitled);
}

/** 只投影已解码的可见消息。搜索与正式回放共用片段位置，不触碰转录、索引或会话缓存。 */
export function projectSessionHistory(decoded: ReturnType<typeof decodeTranscript>, at: number): ChatMessage[] {
  const history = decoded.history;
  const messages: ChatMessage[] = [];
  const liveSnapshots = new Set<ChatMessage>();
  const lastAssistant = new Map<string, ChatMessage>();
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
      if (m.parts.some(hasLiveToolFields)) liveSnapshots.add(prev);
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
    const message: ChatMessage = {
      id,
      role,
      parts: mapped,
      createdAt: at,
      ...(role === "assistant" && m.completion ? { completion: m.completion } : {}),
    };
    messages.push(message);
    const turnId = decoded.mainMessageTurns.get(index);
    if (role === "user") bindPromptTurn(message, turnId);
    else if (turnId) lastAssistant.set(turnId, message);
  }
  // 插话可能将一次请求拆成多条回复，只在末条保留本轮审查身份。
  for (const [turnId, message] of lastAssistant) bindSessionTurn(message, turnId);
  // 旧快照中任意一段结果带有实况字段，整条回复都可能按完成顺序写入。
  for (const message of liveSnapshots) message.parts = snapshotToolParts(message.parts, true);
  return messages;
}

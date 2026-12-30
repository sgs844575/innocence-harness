// Transcript DECODING half of the codec (see transcript.ts for the record
// types and encoders). Split by responsibility: this module canonicalizes
// message/part shapes and folds JSONL rows into history + the route map.
import type { TurnCompletion } from "@innocenceharness/harness-providers";
import { DOCUMENT_PREVIEW_TYPE, isContentRef, validToolOutcome, type Message, type MessagePart, type ToolResultPart } from "@innocenceharness/harness-session";
import { cacheWithoutCapacity, decodeContextUsage, hasRequestEvidence, type MeteredSnapshot } from "./context-usage";
import type { LegacyTurnRecord, SessionMetaRecord, TranscriptRoute, TurnDeltaRecord, TurnRecordV2, TurnRecordV3 } from "./transcript";
import { orderEmbeddedResults } from "./transcript-tool-order";

/**
 * A decoded message: the canonical harness shape plus any parts whose type is
 * outside today's vocabulary (e.g. a future attachment part). Unknown-but-legal
 * parts are preserved verbatim on the message — never dropped, and never
 * misclassified as tool parts when canonical blocks are split.
 */
export interface DecodedMessage extends Message {
  readonly preservedParts?: readonly Record<string, unknown>[];
  /** Validated completion attached to the final assistant block of its turn. */
  readonly completion?: TurnCompletion;
}

const KNOWN_PART_TYPES: ReadonlySet<string> = new Set(["text", "thinking", "toolCall", "toolResult"]);
const FINISH_REASONS = new Set(["stop", "length", "content-filter", "tool-calls", "error", "aborted", "other"]);
const USAGE_FIELDS = ["inputTokens", "outputTokens", "totalTokens", "reasoningTokens", "cachedInputTokens"] as const;

/** Reads only the neutral completion DTO; raw provider data is never hydrated. */
function decodeCompletion(raw: unknown): TurnCompletion | undefined {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return undefined;
  const value = raw as Record<string, unknown>;
  if (typeof value.finishReason !== "string" || !FINISH_REASONS.has(value.finishReason) || typeof value.aborted !== "boolean") {
    return undefined;
  }
  const usageSource = value.usage;
  // 有效旧记录缺少标记时保持原样。显式损坏的计数不能在过滤后被当作未报告的可选字段。
  let incomplete = value.usageIncomplete === undefined ? undefined : value.usageIncomplete !== false;
  const usage = typeof usageSource === "object" && usageSource !== null && !Array.isArray(usageSource)
    ? Object.fromEntries(USAGE_FIELDS.flatMap((field) => {
      const count = (usageSource as Record<string, unknown>)[field];
      if (count !== undefined && typeof count !== "number" &&
        (field === "inputTokens" || field === "outputTokens" || field === "cachedInputTokens")) incomplete = true;
      return typeof count === "number" ? [[field, count]] : [];
    }))
    : undefined;
  return {
    ...(typeof value.providerId === "string" ? { providerId: value.providerId } : {}),
    ...(typeof value.modelId === "string" ? { modelId: value.modelId } : {}),
    ...(usage && Object.keys(usage).length > 0 ? { usage } : {}),
    ...(incomplete !== undefined ? { usageIncomplete: incomplete } : {}),
    finishReason: value.finishReason as TurnCompletion["finishReason"],
    aborted: value.aborted,
    ...(typeof value.responseId === "string" ? { responseId: value.responseId } : {}),
  };
}

/** Associates a turn's completion with the last assistant block only. */
function attachCompletion(messages: DecodedMessage[], completion: TurnCompletion | undefined): DecodedMessage[] {
  if (!completion) return messages;
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]!;
    if (message.role === "assistant") {
      messages[index] = { ...message, completion };
      break;
    }
  }
  return messages;
}

function isKnownPart(raw: unknown): raw is MessagePart {
  if (typeof raw !== "object" || raw === null) return false;
  const p = raw as { type?: unknown };
  return typeof p.type === "string" && KNOWN_PART_TYPES.has(p.type);
}

/** 附件 part 深校验（type 不进 KNOWN 集合，走本分支）：合法附件进 canonical
 *  parts；畸形附件落 preserved（原样保留、可再编码存活，永不冒充合法附件
 *  被消费——转录侧伪造的引用在源头拒收）。 */
function isAttachmentPart(raw: unknown): raw is import("@innocenceharness/harness-session").AttachmentPart {
  if (typeof raw !== "object" || raw === null) return false;
  const part = raw as {
    type?: unknown;
    name?: unknown;
    source?: unknown;
    representations?: unknown;
  };
  if (part.type !== "attachment") return false;
  if (typeof part.name !== "string" || part.name.length === 0) return false;
  if (!isContentRef(part.source)) return false;
  if (!Array.isArray(part.representations)) return false;
  return part.representations.every((rep) => {
    if (typeof rep !== "object" || rep === null) return false;
    const representation = rep as { kind?: unknown; content?: unknown; page?: unknown };
    if (representation.kind !== "text" && representation.kind !== "image") return false;
    if (!isContentRef(representation.content)) return false;
    return representation.page === undefined || typeof representation.page === "number";
  });
}

/** Unknown-but-legal part: an object with a non-empty string `type` we do not know. */
function isUnknownLegalPart(raw: unknown): raw is Record<string, unknown> {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return false;
  const type = (raw as { type?: unknown }).type;
  return typeof type === "string" && type.length > 0 && !KNOWN_PART_TYPES.has(type);
}

function validMessage(raw: unknown): raw is { role: "user" | "assistant"; parts: unknown[] } {
  if (typeof raw !== "object" || raw === null) return false;
  const m = raw as { role?: unknown; parts?: unknown };
  return (m.role === "user" || m.role === "assistant") && Array.isArray(m.parts);
}

/** 损坏的终态降级为旧回执。非法预览不能送给模型，保留原始工具结果正文。 */
function canonicalToolResult(part: ToolResultPart): ToolResultPart {
  if (part.outcome !== undefined && !validToolOutcome(part.outcome, part.isError)) {
    const { outcome: _invalid, ...rest } = part;
    part = rest;
  }
  if (part.previewRef !== undefined &&
      (part.isError || !isContentRef(part.previewRef) || (part.previewRef.mediaType !== DOCUMENT_PREVIEW_TYPE &&
       !/^image\/(png|jpeg|webp|gif)$/.test(part.previewRef.mediaType)))) {
    const { previewRef: _ref, images: _images, ...result } = part;
    return result;
  }
  return part;
}

/** Known parts, plus preserved unknown parts — from the parts array AND from an
 * already-decoded message's `preservedParts` field (re-canonicalization). */
function classifyParts(message: { parts: readonly unknown[]; preservedParts?: unknown }): {
  parts: MessagePart[];
  preserved: Record<string, unknown>[];
} {
  const parts: MessagePart[] = [];
  const preserved: Record<string, unknown>[] = [];
  for (const raw of message.parts) {
    if (isAttachmentPart(raw) || isKnownPart(raw)) {
      parts.push(raw.type === "toolResult" ? canonicalToolResult(raw) : raw);
    } else if (isUnknownLegalPart(raw)) {
      preserved.push(raw);
    }
  }
  if (Array.isArray(message.preservedParts)) {
    for (const raw of message.preservedParts) {
      if (isUnknownLegalPart(raw)) preserved.push(raw);
    }
  }
  return { parts, preserved };
}

/**
 * UI history may put toolResult parts inside assistant messages. Convert it
 * back to canonical harness shape: assistant blocks, then user result blocks.
 * Unknown-but-legal parts stay on their original message: they attach to the
 * message's last canonical block (or form a block of their own when the
 * message produced none) and are NEVER treated as tool parts.
 */
export function canonicalizeHistory(rawMessages: readonly unknown[]): DecodedMessage[] {
  const out: DecodedMessage[] = [];
  for (const raw of rawMessages) {
    if (!validMessage(raw)) continue;
    const { parts, preserved } = classifyParts(raw);
    if (parts.length === 0 && preserved.length === 0) continue;
    if (raw.role === "user") {
      out.push(
        preserved.length === 0
          ? { role: "user", parts }
          : { role: "user", parts, preservedParts: preserved.map((p) => ({ ...p })) },
      );
      continue;
    }

    const blocks: DecodedMessage[] = [];
    let assistant: MessagePart[] = [];
    let results: ToolResultPart[] = [];
    const flushAssistant = () => {
      if (assistant.length > 0) blocks.push({ role: "assistant", parts: assistant });
      assistant = [];
    };
    const flushResults = () => {
      if (results.length > 0) blocks.push({ role: "user", parts: results });
      results = [];
    };
    for (const part of orderEmbeddedResults(parts)) {
      if (part.type === "toolResult") {
        flushAssistant();
        results.push(part);
      } else {
        flushResults();
        assistant.push(part);
      }
    }
    flushAssistant();
    flushResults();

    if (blocks.length === 0) {
      blocks.push({ role: "assistant", parts: [], preservedParts: preserved.map((p) => ({ ...p })) });
    } else {
      const last = blocks[blocks.length - 1]!;
      blocks[blocks.length - 1] = { ...last, preservedParts: preserved.map((p) => ({ ...p })) };
    }
    out.push(...blocks);
  }
  return out;
}

function logicalTurns(messages: Message[]): Message[][] {
  const turns: Message[][] = [];
  let current: Message[] = [];
  for (const message of messages) {
    // 附件-only 用户轮也是真实轮次（规格 §11）：文本或附件 part 均可开轮。
    const startsTurn =
      message.role === "user" &&
      message.parts.some((p) => (p.type === "text" && p.text.length > 0) || p.type === "attachment");
    if (startsTurn && current.length > 0) {
      turns.push(current);
      current = [];
    }
    current.push(message);
  }
  if (current.length > 0) turns.push(current);
  return turns;
}

function textOf(message: Message): string {
  return message.parts.filter((p) => p.type === "text").map((p) => p.text).join("");
}

/** A legacy record's top-level `user` field identifies the turn persisted by
 * that line. Find the last matching textual user message and take it through
 * the end of the snapshot. This is deterministic across cumulative snapshots,
 * restart fragments, canonical/UI shapes, and repeated identical prompts. */
function legacyCurrentTurn(record: LegacyTurnRecord): Message[] {
  if (!Array.isArray(record.history)) return [];
  const messages = canonicalizeHistory(record.history);
  const marker = typeof record.user === "string" ? record.user : "";
  if (!marker) return logicalTurns(messages).at(-1) ?? [];
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i]!;
    if (message.role === "user" && textOf(message) === marker) {
      return messages.slice(i);
    }
  }
  return logicalTurns(messages).at(-1) ?? [];
}

/** turn-v2 rows (and legacy snapshots) belong to the implicit "main" route. */
const MAIN_ROUTE = "main";

function isTurnRecordV3Shape(record: Record<string, unknown>): boolean {
  return (
    typeof record.turnId === "string" &&
    record.turnId.length > 0 &&
    typeof record.routeId === "string" &&
    record.routeId.length > 0 &&
    typeof record.eventId === "string" &&
    typeof record.checkpointId === "string" &&
    (record.parentTurnId === null || typeof record.parentTurnId === "string") &&
    Array.isArray(record.messages)
  );
}

function isTurnDeltaShape(record: Record<string, unknown>): boolean {
  return (
    typeof record.turnId === "string" &&
    record.turnId.length > 0 &&
    typeof record.routeId === "string" &&
    record.routeId.length > 0 &&
    Array.isArray(record.appended)
  );
}

export interface DecodedTranscript {
  /** Main-route conversation history (v2 rows, v3 "main" rows, legacy snapshots). */
  history: DecodedMessage[];
  /** 折叠后每个非空主路由轮次在 history 中的起点。旧快照无显式轮次标识。 */
  mainTurnStarts: ReadonlySet<number>;
  /** 显式主路由记录中的消息下标与轮次身份。包括在轮内消费的用户插话。 */
  mainMessageTurns: ReadonlyMap<number, string>;
  /** Route map: v2 rows map to "main"; v3 rows carry explicit route identity. */
  routes: ReadonlyMap<string, TranscriptRoute>;
  /** Last `session-meta` row of the file (self-describing header), if any. */
  meta?: SessionMetaRecord;
  /** Last valid `context-usage` row's snapshot (meter rows fold last-wins). */
  contextUsage?: MeteredSnapshot;
  lastAt?: string;
  validRecords: number;
}

/** Internal mutable accumulator entry (narrowed to TranscriptRoute on return). */
interface RouteEntry {
  messageTurns?: string[];
  routeId: string;
  parentTurnId: string | null;
  turnIds: string[];
  messages: DecodedMessage[];
}

function routeOf(routes: Map<string, RouteEntry>, routeId: string, parentTurnId: string | null): RouteEntry {
  let entry = routes.get(routeId);
  if (entry === undefined) {
    entry = { routeId, parentTurnId, turnIds: [], messages: [] };
    routes.set(routeId, entry);
  }
  return entry;
}

/** One turn's folding slot: rows of the same (route, turnId) collapse onto the
 * slot — snapshot rows REPLACE the accumulated messages (realtime interim
 * snapshots and crash replays reset the turn; the last snapshot wins),
 * incremental turn-delta rows APPEND to it. The slot's completion comes from
 * the last snapshot row or the last completion-carrying delta. Order of
 * appearance decides the slot's position. */
interface TurnSlot {
  routeId: string;
  parentTurnId: string | null;
  order: number;
  messages: DecodedMessage[];
  completion?: TurnCompletion;
}

function validMetaRecord(raw: unknown): SessionMetaRecord | null {
  if (typeof raw !== "object" || raw === null) return null;
  const record = raw as Partial<SessionMetaRecord> & { type?: unknown };
  if (record.type !== "session-meta") return null;
  if (typeof record.id !== "string" || record.id.length === 0) return null;
  if (typeof record.title !== "string" || typeof record.createdAt !== "number") return null;
  return {
    type: "session-meta",
    at: typeof record.at === "string" ? record.at : "",
    id: record.id,
    title: record.title,
    createdAt: record.createdAt,
    ...(typeof record.workspaceRoot === "string" ? { workspaceRoot: record.workspaceRoot } : {}),
    ...(record.aux === true ? { aux: true } : {}),
    ...(record.forkedFrom && typeof record.forkedFrom === "object" && typeof record.forkedFrom.sessionId === "string"
      ? {
          forkedFrom: {
            sessionId: record.forkedFrom.sessionId,
            ...(typeof record.forkedFrom.messageId === "string" ? { messageId: record.forkedFrom.messageId } : {}),
          },
        }
      : {}),
  };
}

/**
 * Decodes transcript JSONL text. turn-v2 rows and legacy snapshots feed the
 * "main" route history (old lines are read, never rewritten); turn-v3 rows
 * carry explicit route identity, and ancestry is restored through each route's
 * `parentTurnId`. Messages of non-main routes are reachable via the route map
 * and are NOT merged into the main `history`. Rows sharing one (route,
 * turnId) fold with last-wins so real-time interim snapshots never duplicate
 * the turn they precede; `session-meta` header rows are collected the same
 * way (the file describes its own session — the index is a rebuildable cache).
 */
export function decodeTranscript(raw: string, options: {
  includeUsageOnlyReplies?: boolean;
  routeMessageTurns?: boolean;
  /** 恢复计量时为没有用量行的既往主会话保留历史缺口。 */
  includeCacheHistory?: boolean;
} = {}): DecodedTranscript {
  const history: DecodedMessage[] = [];
  const mainTurnStarts = new Set<number>();
  const mainMessageTurns = new Map<number, string>();
  const routes = new Map<string, RouteEntry>();
  const slots = new Map<string, TurnSlot>();
  const seenRawLines = new Set<string>();
  // Stream-order timeline: turn slots at first appearance, legacy pushes
  // inline — mixed legacy/v2 files keep their historical ordering.
  const timeline: Array<{ turn: string } | { legacy: DecodedMessage[] }> = [];
  let seededLegacy = false;
  let meta: SessionMetaRecord | undefined;
  let contextUsage: MeteredSnapshot | undefined;
  let lastAt: string | undefined;
  let validRecords = 0;
  let order = 0;

  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || seenRawLines.has(trimmed)) continue;
    seenRawLines.add(trimmed);
    let parsed: TurnRecordV2 | TurnRecordV3 | LegacyTurnRecord | SessionMetaRecord;
    try {
      parsed = JSON.parse(trimmed) as TurnRecordV2 | TurnRecordV3 | LegacyTurnRecord | SessionMetaRecord;
    } catch {
      continue;
    }
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) continue;
    if (typeof parsed.at === "string") lastAt = parsed.at;

    const metaRecord = validMetaRecord(parsed);
    if (metaRecord) {
      validRecords += 1;
      meta = metaRecord;
      continue;
    }

    if (parsed.type === "turn-v2") {
      const record = parsed as TurnRecordV2;
      if (!Array.isArray(record.messages)) continue;
      validRecords += 1;
      const key = turnSlotKey(MAIN_ROUTE, record.turnId);
      const canonical = canonicalizeHistory(record.messages);
      const existing = slots.get(key);
      if (existing) {
        existing.messages = canonical;
        existing.completion = decodeCompletion(record.completion);
      } else {
        slots.set(key, {
          routeId: MAIN_ROUTE,
          parentTurnId: null,
          order: order++,
          messages: canonical,
          completion: decodeCompletion(record.completion),
        });
        timeline.push({ turn: key });
      }
      continue;
    }

    if (parsed.type === "turn-v3") {
      const record = parsed as unknown as Record<string, unknown>;
      if (!isTurnRecordV3Shape(record)) continue;
      const v3Record = parsed as TurnRecordV3;
      validRecords += 1;
      const key = turnSlotKey(v3Record.routeId, v3Record.turnId);
      const canonical = canonicalizeHistory(v3Record.messages);
      const existing = slots.get(key);
      if (existing) {
        existing.messages = canonical;
        existing.completion = decodeCompletion(v3Record.completion);
      } else {
        slots.set(key, {
          routeId: v3Record.routeId,
          parentTurnId: v3Record.parentTurnId,
          order: order++,
          messages: canonical,
          completion: decodeCompletion(v3Record.completion),
        });
        timeline.push({ turn: key });
      }
      continue;
    }

    if (parsed.type === "turn-delta") {
      const record = parsed as unknown as Record<string, unknown>;
      if (!isTurnDeltaShape(record)) continue;
      const deltaRecord = parsed as TurnDeltaRecord;
      validRecords += 1;
      const key = turnSlotKey(deltaRecord.routeId, deltaRecord.turnId);
      const canonical = canonicalizeHistory(deltaRecord.appended);
      const completion = decodeCompletion(deltaRecord.completion);
      const existing = slots.get(key);
      if (existing) {
        existing.messages.push(...canonical);
        // 无 completion 的增量行不清空此前记录的 completion（仅收尾行携带）。
        if (completion !== undefined) existing.completion = completion;
      } else {
        slots.set(key, {
          routeId: deltaRecord.routeId,
          parentTurnId: null,
          order: order++,
          messages: canonical,
          ...(completion !== undefined ? { completion } : {}),
        });
        timeline.push({ turn: key });
      }
      continue;
    }

    // context-usage rows carry no turn history: last valid row wins, illegal
    // shapes are ignored (never thrown) per the codec's defensive contract.
    const meterRecord = parsed as unknown as Record<string, unknown>;
    if (meterRecord.type === "context-usage") {
      const snapshot = decodeContextUsage(meterRecord.snapshot);
      if (snapshot) {
        validRecords += 1;
        contextUsage = snapshot; // last-wins：后行覆盖前行
      }
      continue;
    }

    const record = parsed as LegacyTurnRecord;
    if (!Array.isArray(record.history)) continue;
    validRecords += 1;
    const allTurns = logicalTurns(canonicalizeHistory(record.history));
    // Legacy runtime persisted only after a model turn completed. A user-only
    // snapshot is a torn/intermediate row, not a completed conversation turn.
    const completed = allTurns.filter((turn) => turn.some((m) => m.role === "assistant"));
    if (completed.length === 0) continue;
    let current: DecodedMessage[];
    if (!seededLegacy) {
      // The first surviving record may already be cumulative (earlier JSONL rows
      // were lost/truncated), so seed every completed turn it contains once.
      current = completed.flat();
      seededLegacy = true;
    } else {
      const tail = legacyCurrentTurn(record);
      current = tail.some((m) => m.role === "assistant") ? tail : [];
    }
    if (current.length > 0) timeline.push({ legacy: current });
  }

  let previousCalls = false;
  for (const entry of timeline) {
    if ("legacy" in entry) {
      if (options.includeCacheHistory && !contextUsage && !previousCalls) previousCalls = hasRequestEvidence(entry.legacy);
      history.push(...entry.legacy);
      continue;
    }
    const slot = slots.get(entry.turn);
    if (!slot) continue;
    const route = routeOf(routes, slot.routeId, slot.parentTurnId);
    route.turnIds.push(slotKeyTurnId(entry.turn));
    const messages = attachCompletion(slot.messages, slot.completion);
    route.messages.push(...messages);
    if (options.routeMessageTurns) {
      const turnId = entry.turn.indexOf(SLOT_SEP) === entry.turn.lastIndexOf(SLOT_SEP) ? slotKeyTurnId(entry.turn) : "";
      const ids = route.messageTurns ??= [];
      for (let i = 0; i < messages.length; i++) ids.push(turnId);
    }
    if (slot.routeId === MAIN_ROUTE) {
      // 分叉复制的正文不属于新会话的请求，尚未回复的输入也不能证明已经派发。
      const inherited = meta?.forkedFrom && slotKeyTurnId(entry.turn).startsWith("fork_");
      if (!inherited && options.includeCacheHistory && !contextUsage && !previousCalls) {
        previousCalls = hasRequestEvidence(messages, slot.completion);
      }
      const start = history.length;
      history.push(...messages);
      // 有用量却没有生成内容的轮次仍需计费。仅在回放请求中还原空回复，
      // 不向路由消息或运行时的模型历史注入占位内容。
      if (options.includeUsageOnlyReplies && slot.completion?.usage && !messages.some((m) => m.role === "assistant")) {
        history.push({ role: "assistant", parts: [], completion: slot.completion });
      }
      if (history.length > start) mainTurnStarts.add(start);
      if (entry.turn.indexOf(SLOT_SEP) === entry.turn.lastIndexOf(SLOT_SEP)) {
        const turnId = slotKeyTurnId(entry.turn);
        for (let i = start; i < history.length; i++) {
          mainMessageTurns.set(i, turnId);
        }
      }
    }
  }
  if (options.includeCacheHistory && !contextUsage && previousCalls) {
    contextUsage = cacheWithoutCapacity({ inputTokens: 0, cachedInputTokens: 0 });
  }
  return { history, mainTurnStarts, mainMessageTurns, routes, ...(meta ? { meta } : {}), ...(contextUsage ? { contextUsage } : {}), lastAt, validRecords };
}

/** Slot key separator: NUL never occurs inside route/turn ids. */
const SLOT_SEP = String.fromCharCode(0);

function turnSlotKey(routeId: string, turnId: string): string {
  return routeId + SLOT_SEP + turnId;
}

/** The turn id half of a slot key. */
function slotKeyTurnId(key: string): string {
  return key.slice(key.lastIndexOf(SLOT_SEP) + SLOT_SEP.length);
}

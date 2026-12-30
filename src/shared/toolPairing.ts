import type { MessagePart, ToolCallPart, ToolResultPart } from "./ipc";
import { validToolId } from "./toolIdentity";

interface ToolPair {
  call: ToolCallPart;
  result?: ToolResultPart;
}

/** 同一个键下重复的调用或回执无法区分，撤销先前的配对。孤立回执不留给未来调用。 */
export function uniquePairs<T = ToolResultPart>() {
  const slots = new Map<string, { result?: T } | null>();
  return {
    open(key: string, pair: { result?: T }) {
      const previous = slots.get(key);
      if (previous) delete previous.result;
      slots.set(key, previous === undefined ? pair : null);
    },
    close(key: string, result: T) {
      const pair = slots.get(key);
      if (!pair) return;
      if (pair.result === undefined) pair.result = result;
      else {
        delete pair.result;
        slots.set(key, null);
      }
    },
  };
}

/** 旧实况中先返回的结果不代表整批已完成，同号调用全部结束后才能安全复用编号。 */
export function liveLegacyPairs<T = ToolResultPart>() {
  const slots = new Map<string, { active: number; pair?: { result?: T } }>();
  return {
    open(key: string, pair: { result?: T }) {
      const active = slots.get(key)?.active ?? 0;
      slots.set(key, { active: active + 1, pair: active === 0 ? pair : undefined });
    },
    close(key: string, result: T) {
      const slot = slots.get(key);
      if (!slot) return;
      if (slot.pair) {
        if (slot.active === 1) slot.pair.result = result;
        else delete slot.pair.result;
      }
      if (slot.active > 0) slot.active -= 1;
    },
  };
}

export function hasLiveToolFields(value: unknown): boolean {
  const part = value as Partial<ToolResultPart> | null;
  return part?.type === "toolResult" && (
    part.durationMs !== undefined || part.precheck !== undefined ||
    part.permissionSource !== undefined || part.permissionNoteStart !== undefined
  );
}

/** 同一条助手消息内按调用顺序输出，正文和思考不会截断实况回执。 */
export function pairToolCalls(parts: readonly MessagePart[], streaming = false): ToolPair[] {
  const pairs: ToolPair[] = [];
  const instances = uniquePairs();
  const live = streaming || parts.some(hasLiveToolFields);
  const active = live ? liveLegacyPairs() : undefined;
  let legacy = uniquePairs();
  let batchStart = 0;
  let results: ToolResultPart[] = [];
  let ordered = !live;

  // 旧记录按调用顺序整批落盘。仅完整、全无实例号和实况字段、编号逐一对应的
  // 批次能按位置还原重号；其余批次只接受各自唯一的旧编号。
  function endBatch() {
    if (ordered && pairs.length - batchStart === results.length
      && results.every((result, i) => result.toolCallId === pairs[batchStart + i]!.call.id)) {
      results.forEach((result, i) => { pairs[batchStart + i]!.result = result; });
    }
    batchStart = pairs.length;
    legacy = uniquePairs();
    results = [];
    ordered = !live;
  }

  for (const part of parts) {
    if (part.type !== "toolCall" && part.type !== "toolResult") continue;
    if (part.type === "toolCall" && results.length) endBatch();
    const id = part.type === "toolCall" ? part.id : part.toolCallId;
    const keyed = part.invocationId !== undefined;
    const valid = validToolId(id) && (!keyed || validToolId(part.invocationId));
    if (keyed || !valid) ordered = false;
    const key = keyed && valid ? JSON.stringify([id, part.invocationId]) : id;
    const index = keyed ? instances : active ?? legacy;
    if (part.type === "toolCall") {
      const pair: ToolPair = { call: part };
      pairs.push(pair);
      if (valid) index.open(key, pair);
    } else {
      results.push(part);
      if (valid) index.close(key, part);
    }
  }
  endBatch();
  return pairs;
}

/** 分叉或重发会丢弃实况字段。已知存在歧义的回执须保留失效标记，以免重读时
 * 被误判为按调用顺序落盘的完整旧批次。单独的结果块不在这里推断归属。 */
export function snapshotToolParts(parts: MessagePart[], streaming?: boolean): MessagePart[] {
  if (!parts.some((part) => part.type === "toolCall" && part.invocationId === undefined)) return parts;
  const unresolved = new Set<ToolCallPart>();
  const matched = new Set<ToolResultPart>();
  const confirmed = new Map<ToolCallPart, ToolResultPart>();
  for (const { call, result } of pairToolCalls(parts, streaming)) {
    if (result) {
      matched.add(result);
      confirmed.set(call, result);
    } else if (call.invocationId === undefined) unresolved.add(call);
  }
  if (confirmed.size && (streaming || parts.some(hasLiveToolFields))) {
    parts = restoreLegacyBatches(parts, confirmed);
  }
  if (!unresolved.size) return parts;
  const ids = new Set(Array.from(unresolved, (call) => call.id));
  const ambiguous = new Set<string>();
  for (const part of parts) {
    if (part.type === "toolResult" && part.invocationId === undefined &&
        ids.has(part.toolCallId) && !matched.has(part)) ambiguous.add(part.toolCallId);
  }
  // 两端一并标记，下一次恢复才不会把这些调用再次计入在途数量。
  return parts.map((part) => {
    if ((part.type !== "toolCall" && part.type !== "toolResult") || part.invocationId !== undefined) return part;
    if (part.type === "toolCall" && unresolved.has(part) && ambiguous.has(part.id)) return { ...part, invocationId: "" };
    if (part.type === "toolResult" && !matched.has(part) && ambiguous.has(part.toolCallId)) return { ...part, invocationId: "" };
    return part;
  });
}

/** 旧编号可在上一次完成后复用。把能确认的结果归回各自的连续调用段，
 * 防止相邻的慢调用跨段返回时，将已经结束的两次同号调用重新拼成并发调用。 */
function restoreLegacyBatches(parts: MessagePart[], confirmed: Map<ToolCallPart, ToolResultPart>): MessagePart[] {
  const results = new Set(confirmed.values());
  const ordered: MessagePart[] = [];
  const pending = new Set<ToolResultPart>();
  let closing = false;
  for (const part of parts) {
    if (part.type === "toolResult") {
      if (results.has(part) && !pending.delete(part)) continue;
      closing = true;
    } else if (closing) {
      for (const result of pending) ordered.push(result);
      pending.clear();
      closing = false;
    }
    if (part.type === "toolCall") {
      const result = confirmed.get(part);
      if (result) pending.add(result);
    }
    ordered.push(part);
  }
  return ordered;
}

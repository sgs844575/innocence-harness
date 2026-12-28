import type { MessagePart } from "@innocenceharness/harness-session";

interface Pair {
  call: number;
  result?: number;
}

function keyOf(part: MessagePart) {
  if (part.type !== "toolCall" && part.type !== "toolResult") return;
  const id = part.type === "toolCall" ? part.id : part.toolCallId;
  const valid = (value: unknown) => typeof value === "string" && value.length && value === value.trim();
  if (valid(id) && (part.invocationId === undefined || valid(part.invocationId))) {
    return JSON.stringify([id, part.invocationId]);
  }
}

/** 实况中的并行工具会交错完成。只在同一条助手消息内、调用和结果能唯一匹配时，
 * 将尚有调用在途的结果推迟到最后一个结果处，按调用顺序还原为连续结果块。 */
export function orderEmbeddedResults(parts: MessagePart[]): MessagePart[] {
  if (!parts.some((part) => part.type === "toolResult")) return parts;
  const pairs = new Map<string, Pair | null>();
  for (const [index, part] of parts.entries()) {
    const key = keyOf(part);
    if (!key) continue;
    const prior = pairs.get(key);
    if (part.type === "toolCall" && prior === undefined) pairs.set(key, { call: index });
    else if (part.type === "toolResult" && prior && prior.result === undefined) prior.result = index;
    else pairs.set(key, null);
  }

  const ends = new Map<number, number>();
  const matched = new Set<number>();
  for (const pair of pairs.values()) {
    if (pair?.result === undefined) continue;
    ends.set(pair.call, pair.result);
    matched.add(pair.result);
  }
  if (!ends.size) return parts;

  const ordered: MessagePart[] = [];
  let pending: MessagePart[] = [];
  let through = -1;
  for (const [index, part] of parts.entries()) {
    const end = ends.get(index);
    if (end !== undefined) {
      through = Math.max(through, end);
      pending.push(parts[end]!);
    }
    if (!matched.has(index)) ordered.push(part);
    if (index === through) {
      for (const result of pending) ordered.push(result);
      pending = [];
    }
  }
  return ordered;
}

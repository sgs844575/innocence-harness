import type { ChatMessage, MessagePart } from "../../../../shared/ipc";
import { segmentParts, type Segment } from "./segmentParts";
import { applyPendingBoundaries, visibleToolSegments, type StreamDisplayOptions } from "./toolGrouping";
import { buildToolRows, type ToolRowModel } from "./toolRows";

type TimelineSegment = Exclude<Segment, { kind: "tools" }> | { kind: "tools"; rows: ToolRowModel[] };

function visibleSegments(parts: readonly MessagePart[], rows: ToolRowModel[], stream?: StreamDisplayOptions, thinkingSeen = false) {
  const segments: TimelineSegment[] = [];
  let start = 0;
  let end = 0;
  const flush = () => {
    if (start === end) return;
    const tools = rows.slice(start, end);
    const groups = stream?.showTodos === false ? visibleToolSegments(tools, false) : [tools];
    for (const group of groups) segments.push({ kind: "tools", rows: group });
    start = end;
  };
  for (const segment of segmentParts(parts)) {
    if (segment.kind === "tools") {
      end += segment.parts.length;
      continue;
    }
    if (!segment.text.trim()) continue;
    if (segment.kind === "thinking") {
      if (thinkingSeen && stream?.showThinking === false) continue;
      thinkingSeen = true;
    }
    flush();
    segments.push(segment);
  }
  flush();
  return segments;
}

/** 一条助手消息只配对一次。过程与摘要共享同一组可见段，统计仍保留原调用。 */
export function messageTimeline(message: ChatMessage, stream?: StreamDisplayOptions) {
  const rows = message.parts.some(part => part.type === "toolCall")
    ? applyPendingBoundaries(buildToolRows(message.parts, message.streaming), stream?.pendingByMessage?.get(message.id))
    : [];
  return { rows, segments: visibleSegments(message.parts, rows, stream) };
}

interface ToolPrefix {
  id: string;
  parts: MessagePart[];
  pending?: ReadonlySet<string>;
  showThinking?: boolean;
  showTodos?: boolean;
  rows: ToolRowModel[];
  segments: TimelineSegment[];
  thinkingSeen: boolean;
  trailing: MessagePart[];
}

/** 仅流中的同一条消息可复用上次已提交的不可变前缀。尾部的调用或回执
 *  都可能撤销前面看似成功的配对，因此核对直到最后一条工具事件。 */
export function projectMessage(message: ChatMessage, stream?: StreamDisplayOptions, previous?: ToolPrefix) {
  const { parts, id } = message;
  let end = message.streaming ? parts.length : 0;
  while (end && parts[end - 1]!.type !== "toolCall" && parts[end - 1]!.type !== "toolResult") end--;
  if (!end) return { timeline: messageTimeline(message, stream), prefix: undefined };
  const pending = stream?.pendingByMessage?.get(id);
  let prefix = previous;
  if (!prefix || prefix.id !== id || prefix.pending !== pending ||
      prefix.showThinking !== stream?.showThinking || prefix.showTodos !== stream?.showTodos ||
      prefix.parts.length !== end || !prefix.parts.every((part, i) => part === parts[i])) {
    const rows = applyPendingBoundaries(buildToolRows(parts, true), pending);
    // 只有调用能截断正文。最后一次调用与迟到回执之间的文字仍与后续增量归并。
    let split = end;
    while (split && parts[split - 1]!.type !== "toolCall") split--;
    const segments = visibleSegments(parts.slice(0, split), rows, stream);
    prefix = {
      id, parts: parts.slice(0, end), pending, showThinking: stream?.showThinking, showTodos: stream?.showTodos,
      rows, segments, thinkingSeen: segments.some(part => part.kind === "thinking"),
      trailing: parts.slice(split, end).filter(part => part.type === "text" || part.type === "thinking"),
    };
  }
  const tail = parts.slice(end);
  const text = prefix.trailing.length ? prefix.trailing.concat(tail) : tail;
  const segments = text.length
    ? prefix.segments.concat(visibleSegments(text, [], stream, prefix.thinkingSeen))
    : prefix.segments;
  return { prefix, timeline: { rows: prefix.rows, segments } };
}

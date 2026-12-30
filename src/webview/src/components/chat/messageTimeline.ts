import type { ChatMessage } from "../../../../shared/ipc";
import { segmentParts, type Segment } from "./segmentParts";
import { applyPendingBoundaries, visibleToolSegments, type StreamDisplayOptions } from "./toolGrouping";
import { buildToolRows, type ToolRowModel } from "./toolRows";

type TimelineSegment = Exclude<Segment, { kind: "tools" }> | { kind: "tools"; rows: ToolRowModel[] };

/** 一条助手消息只配对一次。过程与摘要共享同一组可见段，统计仍保留原调用。 */
export function messageTimeline(message: ChatMessage, stream?: StreamDisplayOptions) {
  const rows = applyPendingBoundaries(buildToolRows(message.parts, message.streaming), stream?.pendingByMessage?.get(message.id));
  const segments: TimelineSegment[] = [];
  let start = 0;
  let end = 0;
  let thinkingSeen = false;
  const flush = () => {
    if (start === end) return;
    const tools = rows.slice(start, end);
    const groups = stream?.showTodos === false ? visibleToolSegments(tools, false) : [tools];
    for (const group of groups) segments.push({ kind: "tools", rows: group });
    start = end;
  };
  for (const segment of segmentParts(message.parts)) {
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
  return { rows, segments };
}

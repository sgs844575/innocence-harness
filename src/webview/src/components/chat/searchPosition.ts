import type { ChatMessage } from "../../../../shared/ipc";
import type { SearchHit } from "../../../../shared/sessionSearchIpc";
import { pairToolCalls } from "../../../../shared/toolPairing";
import { searchSegments } from "../../../../shared/searchSegments";
import type { ToolRowTarget } from "./useToolExpansion";
import type { messageTimeline } from "./messageTimeline";

interface Position {
  /** 实际投影后的正文段与该段内的字符位置。 */
  segment?: number;
  offset?: number;
  tool?: ToolRowTarget;
  excerpt?: SearchHit;
}

export function searchPart(message: ChatMessage, hit?: SearchHit) {
  if (hit?.partIndex === undefined || (hit.role && hit.role !== message.role)) return;
  const part = message.parts[hit.partIndex];
  if (hit.source === "message" && part?.type === "text" &&
    (searchSegments(message).get(hit.partIndex) ?? part.text).startsWith(hit.match, hit.offset)) return part;
  if (hit.source === "attachment" && part?.type === "attachment") return part;
  if (hit.source === "tool" && part?.type === "toolResult" && part.content.startsWith(hit.match, hit.offset)) return part;
}

/** 只投影一条已选消息。沿用回执配对和正文分段规则，不按查询、文件名或工具名猜测位置。 */
export function searchPosition(message: ChatMessage, timeline: ReturnType<typeof messageTimeline>, hit?: SearchHit): Position {
  const part = searchPart(message, hit);
  if (!hit || !part) return {};
  if (part.type === "toolResult") {
    const index = pairToolCalls(message.parts, message.streaming).findIndex((pair) => pair.result === part);
    const row = timeline.rows[index];
    if (row?.rowKey && timeline.segments.some((segment) => segment.kind === "tools" && segment.rows.includes(row))) {
      return { tool: { rowKey: row.rowKey, sequence: hit.key, query: hit.match, searchHit: hit } };
    }
    return { excerpt: hit };
  }
  if (part.type !== "text") return { excerpt: hit };
  // 同一调用间的正文片段合并，迟到回执和思考不会中断正文，纯空白段不占位。
  let groups = 0;
  let offset = hit.offset;
  let visible = false;
  for (let index = 0; index < hit.partIndex!; index++) {
    const preceding = message.parts[index]!;
    if (preceding.type === "toolCall") {
      if (visible) groups++;
      offset = hit.offset;
      visible = false;
    } else if (preceding.type === "text") {
      offset += preceding.text.length;
      visible ||= !!preceding.text.trim();
    }
  }
  const segment = timeline.segments.findIndex((item) => item.kind === "text" && groups-- === 0);
  return segment < 0 ? { excerpt: hit } : { segment, offset };
}

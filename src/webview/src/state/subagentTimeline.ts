import type { SubagentLifecycleEvent } from "../../../shared/ipc";
import type { SubagentRunEntry } from "./subagentRuns";
import type { SubagentRunTool } from "./subagentTools";

/** 事件 → 对话时间线：thinkingDelta/textSegment 只延续紧邻的同类条目（其余
 *  任何事件都已把末位换走，天然分段）；tool 载荷按 call/result 独立成条追加。
 *  thinkingSegment（段落闭合事件，落盘）与实况 thinkingDelta 去重：delta 已把
 *  同一段推理累积成紧邻的思考条目时（等长同文 = 同一段）不重复落条；回放流
 *  没有 delta，闭合段直接落成新条目。 */
export function applyRunEntries(
  entries: SubagentRunEntry[],
  event: SubagentLifecycleEvent,
  at: number,
  thinkingOpen: boolean,
): SubagentRunEntry[] {
  let next = entries;
  if (event.thinkingDelta) {
    const last = entries[entries.length - 1];
    next =
      thinkingOpen && last?.kind === "thinking"
        ? [...entries.slice(0, -1), { kind: "thinking", text: last.text + event.thinkingDelta }]
        : [...entries, { kind: "thinking", text: event.thinkingDelta }];
  }
  if (event.thinkingSegment) {
    const last = next[next.length - 1];
    // 重载后首个增量可能从段落中间开始。闭合事件只替换正在汇集的那个段落。
    const prior = (thinkingOpen || event.thinkingDelta) && last?.kind === "thinking" ? next.slice(0, -1) : next;
    next = [...prior, { kind: "thinking", text: event.thinkingSegment }];
  }
  if (event.textSegment) {
    const last = next[next.length - 1];
    next =
      last?.kind === "text"
        ? [...next.slice(0, -1), { kind: "text", text: last.text + event.textSegment }]
        : [...next, { kind: "text", text: event.textSegment }];
  }
  if (event.tool) {
    next = [...next, { kind: "tool", tool: { ...event.tool, at } }];
  }
  return next;
}

/** 渲染分段：续跑 prompt、思考段、正文段与「连续工具条目」组成的工具组按
 *  事件顺序交替——思考/正文被工具活动打断即成独立段落，工具不跨段合组。 */
export type SubagentRunChunk =
  | { kind: "prompt"; text: string }
  | { kind: "thinking"; text: string }
  | { kind: "text"; text: string }
  | { kind: "tools"; tools: SubagentRunTool[] };

export function runConversationChunks(entries: readonly SubagentRunEntry[]): SubagentRunChunk[] {
  const chunks: SubagentRunChunk[] = [];
  // 已知调用可跨中间的正文和思考段回填结果。续跑和历史无编号事件保留原分段。
  const pending = new Map<string, { name: string; group: SubagentRunTool[] } | null>();
  for (const entry of entries) {
    if (entry.kind === "thinking" || entry.kind === "prompt") {
      if (entry.kind === "prompt") pending.clear();
      chunks.push({ kind: entry.kind, text: entry.text });
      continue;
    }
    if (entry.kind === "text") {
      const last = chunks[chunks.length - 1];
      if (last?.kind === "text") last.text += entry.text;
      else chunks.push({ kind: "text", text: entry.text });
      continue;
    }
    const { invocationId, phase, name } = entry.tool;
    const call = invocationId ? pending.get(invocationId) : undefined;
    if (invocationId && phase === "result" && call && call.name === name) {
      call.group.push(entry.tool);
      pending.delete(invocationId);
      continue;
    }
    const last = chunks[chunks.length - 1];
    const group = last?.kind === "tools" ? last.tools : [];
    if (last?.kind !== "tools") chunks.push({ kind: "tools", tools: group });
    if (call === null && phase === "result") {
      const { precheck: _precheck, permissionSource: _source, ...plain } = entry.tool;
      group.push(plain);
    } else {
      group.push(entry.tool);
    }
    if (invocationId && phase === "call") {
      pending.set(invocationId, pending.has(invocationId) ? null : { name, group });
    }
  }
  return chunks;
}

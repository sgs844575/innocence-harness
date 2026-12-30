import type { SubagentLifecycleEvent } from "../../../shared/ipc";
import type { SubagentRunEntry } from "./subagentRuns";
import { indexRunTools, type RunToolItem, type SubagentRunTool } from "./subagentTools";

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
  if (!event.thinkingDelta && !event.thinkingSegment && !event.textSegment && !event.tool) return entries;
  return appendRunEntries([...entries], event, at, thinkingOpen, true);
}

/** 实况存储可复用条目数组，避免每个正文增量复制整条时间线；纯归约路径会克隆末项。 */
export function appendRunEntries(
  entries: SubagentRunEntry[],
  event: SubagentLifecycleEvent,
  at: number,
  thinkingOpen: boolean,
  cloneLast = false,
): SubagentRunEntry[] {
  if (event.thinkingDelta) {
    const index = entries.length - 1;
    const last = entries[index];
    if (thinkingOpen && last?.kind === "thinking") {
      if (cloneLast) entries[index] = { ...last, text: last.text + event.thinkingDelta };
      else last.text += event.thinkingDelta;
    } else {
      entries.push({ kind: "thinking", text: event.thinkingDelta });
    }
  }
  if (event.thinkingSegment) {
    const index = entries.length - 1;
    const last = entries[index];
    // 重载后首个增量可能从段落中间开始。闭合事件只替换正在汇集的那个段落。
    if ((thinkingOpen || event.thinkingDelta) && last?.kind === "thinking") {
      if (cloneLast) entries[index] = { ...last, text: event.thinkingSegment };
      else last.text = event.thinkingSegment;
    } else {
      entries.push({ kind: "thinking", text: event.thinkingSegment });
    }
  }
  if (event.textSegment) {
    const index = entries.length - 1;
    const last = entries[index];
    if (last?.kind === "text") {
      if (cloneLast) entries[index] = { ...last, text: last.text + event.textSegment };
      else last.text += event.textSegment;
    } else {
      entries.push({ kind: "text", text: event.textSegment });
    }
  }
  if (event.tool) {
    entries.push({ kind: "tool", tool: { ...event.tool, at } });
  }
  return entries;
}

export type SubagentRunChunk<T = SubagentRunTool> =
  | { kind: "prompt"; text: string }
  | { kind: "thinking"; text: string }
  | { kind: "text"; text: string }
  | { kind: "tools"; tools: T[] };

/** 分区内先核对全部回执，再按调用原位分段。正文和可见思考阻断折叠，但迟到
 *  回执可以回到它们之前的调用。原始事件留在运行记录里，不调整归档顺序。 */
function sectionChunks(entries: readonly SubagentRunEntry[], showThinking: boolean) {
  const items = indexRunTools(entries.flatMap(entry => entry.kind === "tool" ? [entry.tool] : []));
  const chunks: SubagentRunChunk<RunToolItem>[] = [];
  let next = 0;
  let seenThinking = false;
  let text = "";
  function flushText() {
    if (text.trim()) chunks.push({ kind: "text", text });
    text = "";
  }
  for (const entry of entries) {
    if (entry.kind === "text") {
      text += entry.text;
    } else if (entry.kind === "tool") {
      const item = items[next++];
      if (!item) continue;
      flushText();
      const last = chunks.at(-1);
      if (last?.kind === "tools") last.tools.push(item);
      else chunks.push({ kind: "tools", tools: [item] });
    } else {
      if (entry.kind === "thinking") {
        if (!entry.text.trim() || (!showThinking && seenThinking)) continue;
        seenThinking = true;
      }
      flushText();
      chunks.push(entry);
    }
  }
  flushText();
  return chunks;
}

/** 每个续跑提示开启新的编号空间，即使提示本身为空。 */
export function runSections(entries: readonly SubagentRunEntry[], showThinking = true) {
  const sections: SubagentRunChunk<RunToolItem>[][] = [];
  let start = 0;
  for (let i = 0; i < entries.length; i++) {
    if (entries[i]!.kind !== "prompt") continue;
    sections.push(sectionChunks(entries.slice(start, i), showThinking));
    start = i;
  }
  sections.push(sectionChunks(entries.slice(start), showThinking));
  return sections;
}

/** 兼容按工具事件读取分段的调用者。缩小到单个连续工具段后不能重新认领孤立结果。 */
export function runConversationChunks(entries: readonly SubagentRunEntry[]): SubagentRunChunk[] {
  return runSections(entries).flat().map(chunk => {
    if (chunk.kind !== "tools") return chunk;
    const tools = chunk.tools.flatMap(({ tool, result, index }) => {
      if (result) return [tool, result];
      if (tool.phase === "call") return [tool];
      const { precheck: _precheck, permissionSource: _source, ...plain } = tool;
      return [index > 0 ? { ...plain, standalone: true } : plain];
    });
    return { kind: "tools", tools };
  });
}

// 子代理运行档案的持久化半边（会话外观的存储职责拆分）：lifecycle 事件按
// 会话追加到主转录文件旁的 sidecar（同目录 <id>.subagents.jsonl），启动后
// 按会话读回回放建档——面板历史由此跨进程重启存活。流式 delta 不落盘（正文
// 以终态 final/error 与已闭合的 textSegment 分段回放，思考以已闭合的
// thinkingSegment 回放，工具轨迹与状态也是档案骨架）；读写均防御式，坏行
// 跳过不阻断启动。本模块不依赖 Electron（Node 可测）。
import fs from "node:fs";
import path from "node:path";
import { isContentRef, validToolOutcome } from "@innocenceharness/harness-session";
import type { SubagentHistoryEntry, SubagentLifecycleEvent } from "../shared/ipc";
import { safeSubagentSummary } from "@innocenceharness/harness-agent";
import { archivedSubagentEvent } from "../shared/subagentIpc";
import { validToolId } from "../shared/toolIdentity";

export type { SubagentHistoryEntry } from "../shared/ipc";

/** 与主转录同目录的 sidecar：<dirname(mainFile)>/<id>.subagents.jsonl。 */
export function subagentHistoryFile(mainFile: string | null, id: string): string | null {
  return mainFile ? path.join(path.dirname(mainFile), `${id}.subagents.jsonl`) : null;
}

/** 已确保存在的目录（避免转发热路径上每次 append 都 mkdirSync）。 */
const ensuredDirs = new Set<string>();

/** 追加一条事件（delta/thinkingDelta 流式事件不落盘：流式正文以终态
 *  final/error 与已闭合 textSegment 呈现，思考以已闭合 thinkingSegment
 *  呈现；空会话 id 不落盘：无主事件只会汇入永不被读回/清理的垃圾档案）；
 *  best-effort。 */
export function appendSubagentHistoryEvent(file: string | null, event: SubagentLifecycleEvent, at: number): void {
  if (!file || event.parentSessionId === "" || event.delta !== undefined || event.thinkingDelta !== undefined) return;
  try {
    const dir = path.dirname(file);
    if (!ensuredDirs.has(dir)) {
      fs.mkdirSync(dir, { recursive: true });
      ensuredDirs.add(dir);
    }
    const info = fs.lstatSync(file, { throwIfNoEntry: false });
    if (info && (!info.isFile() || info.nlink !== 1)) return;
    fs.appendFileSync(file, `${JSON.stringify({ at, event: archivedSubagentEvent(event) })}\n`, "utf8");
  } catch {
    // 档案写失败不阻断事件转发与聊天轮次。
  }
}

const textFields = ["prompt", "final", "error", "thinkingSegment", "textSegment", "delta", "thinkingDelta"] as const;

function validTool(tool: NonNullable<SubagentLifecycleEvent["tool"]>) {
  return !!tool && typeof tool === "object" && !Array.isArray(tool) && validToolId(tool.name) &&
    (tool.phase === "call" || tool.phase === "result") &&
    (tool.invocationId === undefined || validToolId(tool.invocationId)) &&
    (tool.title === undefined || typeof tool.title === "string") &&
    (tool.result === undefined || typeof tool.result === "string") &&
    (tool.isError === undefined || typeof tool.isError === "boolean") &&
    (tool.args === undefined || (!!tool.args && typeof tool.args === "object" && !Array.isArray(tool.args))) &&
    (tool.previewRef === undefined || isContentRef(tool.previewRef));
}

/** 只采纳当前父会话的合法档案事件。旧记录缺身份时不能通过补名或回退推断控制。 */
function historyEntry(raw: unknown, parent?: string): SubagentHistoryEntry | undefined {
  if (!raw || typeof raw !== "object") return;
  const { at, event } = raw as SubagentHistoryEntry;
  if (!Number.isSafeInteger(at) || at < 0 || !event || !validToolId(event.childId) || !validToolId(event.parentSessionId) ||
      (parent !== undefined && event.parentSessionId !== parent) ||
      !["started", "running", "completed", "failed", "cancelled"].includes(event.status)) return;
  if (event.parentInvocationId !== undefined && !validToolId(event.parentInvocationId)) return;
  if (event.tool !== undefined && !validTool(event.tool)) return;
  const archived: SubagentLifecycleEvent = {
    childId: event.childId, parentSessionId: event.parentSessionId, status: event.status,
    description: safeSubagentSummary(event.description, [event.prompt]),
    ...(validToolId(event.recordId) && { recordId: event.recordId }),
    ...(event.parentInvocationId && { parentInvocationId: event.parentInvocationId }),
    ...(typeof event.agentType === "string" && event.agentType.trim() && { agentType: event.agentType }),
    ...(typeof event.displayName === "string" && event.displayName.trim() && { displayName: event.displayName }),
    ...((event.phase === "queued" || event.phase === "running") && { phase: event.phase }),
    ...(event.resumed === true && event.status === "running" && { resumed: true }),
    ...(event.tool && { tool: event.tool }),
  };
  for (const field of textFields) {
    const value = event[field];
    if (value === undefined) continue;
    if (typeof value !== "string") return;
    archived[field] = value;
  }
  const clean = archivedSubagentEvent(archived);
  if (clean.tool && (clean.tool.phase !== "result" || !validToolOutcome(clean.tool.outcome, clean.tool.isError))) {
    delete clean.tool.outcome;
  }
  return { at, event: clean };
}

/** 缺文件返回空，读取失败单独告知宿主，不能把不可读的档案误当成空记录。 */
export function readSubagentHistory(file: string | null, parent?: string): SubagentHistoryEntry[] {
  if (!file) return [];
  let text: string;
  try {
    const info = fs.lstatSync(file, { throwIfNoEntry: false });
    if (!info) return [];
    if (!info.isFile() || info.nlink !== 1) throw new Error("Invalid subagent history");
    text = fs.readFileSync(file, "utf8");
  } catch {
    throw new Error("Subagent history unavailable");
  }
  const entries: SubagentHistoryEntry[] = [];
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const entry = historyEntry(JSON.parse(trimmed), parent);
      if (entry) entries.push(entry);
    } catch {
      // 坏行（截断/手改）：跳过，后续行仍可回放。
    }
  }
  return entries;
}

/** 会话删除时一并移除档案（与 transcript 同生命周期）；best-effort。 */
export function deleteSubagentHistory(file: string | null): void {
  if (!file) return;
  try {
    fs.rmSync(file, { force: true });
  } catch {
    // 删除失败只留下孤儿档案文件，不影响会话删除。
  }
}

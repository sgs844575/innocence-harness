import { safeSubagentSummary } from "@innocenceharness/harness-agent";
import { archivedSubagentEvent } from "../../../shared/subagentIpc";
import type { SubagentRunTool } from "./subagentTools";
import type { LiveSubagent, SubagentHistoryEntry, SubagentLifecycleEvent, SubagentStatus } from "../../../shared/ipc";
import { applyRunEntries } from "./subagentTimeline";

export { pairedRunTools, type SubagentRunTool, type SubagentRunToolRow } from "./subagentTools";
export { runConversationChunks, type SubagentRunChunk } from "./subagentTimeline";

/** 对话时间线条目：一段思考文本、一段已闭合正文、一次工具活动（call/result
 *  各自成条）或一条续跑 prompt（resume 重开时追加，与初始 prompt 同形态展示）。 */
export type SubagentRunEntry =
  | { kind: "prompt"; text: string }
  | { kind: "thinking"; text: string }
  | { kind: "text"; text: string }
  | { kind: "tool"; tool: SubagentRunTool };

export interface SubagentRun {
  childId: string;
  parentSessionId: string;
  /** 派生它的 Task 调用 id（关联时间线工具行）。 */
  parentInvocationId?: string;
  agentType?: string;
  displayName?: string;
  /** 仅有真实阶段、授权的回执才显示明确状态和控制。 */
  phase?: "queued" | "running";
  canCancel?: boolean;
  resumed?: true;
  invocationIds?: readonly string[];
  /** 存活快照仅带摘要，等待归档补全原始详情。 */
  partial?: true;
  firstLiveRecord?: string;
  shortId?: string;
  stopping?: boolean;
  cancelFailed?: boolean;
  description: string;
  prompt?: string;
  status: SubagentStatus;
  /** 运行中累加的子代理文本输出（含已闭合段与未闭合流式尾部）。 */
  text: string;
  /** 已闭合正文段（textSegment）的累计长度：run.text.slice(0, closedTextLength)
   *  已入 entries 的 text 条目，slice 之后是未闭合的流式尾部。 */
  closedTextLength?: number;
  thinkingOpen?: boolean;
  /** 对话时间线（按事件顺序）：思考/正文段与工具活动穿插成段。 */
  entries: SubagentRunEntry[];
  final?: string;
  error?: string;
  startedAt: number;
  endedAt?: number;
}

export type SubagentRunsState = Readonly<Record<string, SubagentRun>>;
export const initialSubagentRunsState: SubagentRunsState = {};
export const runKey = (parentSessionId: string, childId: string) => JSON.stringify([parentSessionId, childId]);

const TERMINAL: ReadonlySet<SubagentStatus> = new Set(["completed", "failed", "cancelled"]);

function callFields(event: SubagentLifecycleEvent, ids: readonly string[] = []) {
  const id = event.parentInvocationId;
  return {
    parentInvocationId: id, invocationIds: id ? [...ids, id] : ids,
    canCancel: !!id && event.canCancel === true, phase: event.phase,
  };
}

export function reduceSubagentRuns(
  state: SubagentRunsState, event: SubagentLifecycleEvent, at: number = Date.now(),
): SubagentRunsState {
  if (!event.childId || !event.parentSessionId) return state;
  const key = runKey(event.parentSessionId, event.childId);
  const existing = state[key];
  const resume = event.status === "running" && event.resumed === true;
  if (!existing) {
    if (event.status !== "started" && !resume) return state;
    const run: SubagentRun = {
      childId: event.childId, parentSessionId: event.parentSessionId, ...callFields(event),
      ...(event.displayName && { displayName: event.displayName }),
      ...(event.agentType && { agentType: event.agentType }),
      description: safeSubagentSummary(event.description, [event.prompt]), status: event.status, text: "", startedAt: at,
      ...(resume ? { resumed: true, partial: true, firstLiveRecord: event.recordId } : event.prompt ? { prompt: event.prompt } : {}),
      entries: resume ? [{ kind: "prompt", text: event.prompt ?? "" }] : [],
    };
    return { ...state, [key]: run };
  }

  if (resume) {
    if (existing.endedAt === undefined ||
        (event.parentInvocationId && existing.invocationIds?.includes(event.parentInvocationId))) return state;
    const run: SubagentRun = {
      ...existing, ...callFields(event, existing.invocationIds), status: "running", resumed: true,
      description: safeSubagentSummary(event.description || existing.description, [
        existing.prompt, event.prompt, ...existing.entries.flatMap(entry => entry.kind === "prompt" ? [entry.text] : []),
      ]),
      ...(existing.partial && !existing.firstLiveRecord && { firstLiveRecord: event.recordId }),
      endedAt: undefined, final: undefined, error: undefined, thinkingOpen: false,
      // 即使旧档案缺少续跑提示，也不能将新一轮工具与前一次未决调用配对。
      entries: [...existing.entries, { kind: "prompt", text: event.prompt ?? "" }],
    };
    return { ...state, [key]: run };
  }
  if (existing.endedAt !== undefined || event.status === "started") return state;
  // 续跑中旧回执可能晚到，不允许仅凭同一运行编号结束新调用。
  if (existing.parentInvocationId && (event.parentInvocationId || existing.resumed) &&
      event.parentInvocationId !== existing.parentInvocationId) return state;
  const next: SubagentRun = {
    ...existing, status: event.status,
    ...(event.phase && { phase: event.phase }),
    ...(existing.partial && !existing.firstLiveRecord && { firstLiveRecord: event.recordId }),
    // 窗口重载时可能只收到一段正文的后半部，闭合事件提供这一段的完整版本。
    text: event.textSegment ? existing.text.slice(0, existing.closedTextLength ?? 0) + event.textSegment
      : event.delta ? existing.text + event.delta : existing.text,
    ...(event.textSegment && { closedTextLength: (existing.closedTextLength ?? 0) + event.textSegment.length }),
    entries: applyRunEntries(existing.entries, event, at, existing.thinkingOpen === true),
    thinkingOpen: !!event.thinkingDelta && !event.thinkingSegment,
    ...(event.final !== undefined ? { final: event.final } : {}),
    ...(event.error !== undefined ? { error: event.error } : {}),
    ...(TERMINAL.has(event.status) && { endedAt: at, canCancel: false }),
  };
  return { ...state, [key]: next };
}

/** 一个会话的运行列表（按开始时间升序）。 */
export function runsForSession(state: SubagentRunsState, sessionId: string | null): SubagentRun[] {
  if (sessionId === null) return [];
  return Object.values(state)
    .filter((run) => run.parentSessionId === sessionId)
    .sort((a, b) => a.startedAt - b.startedAt);
}

/** 分组视图：存活（started/running）一组、已结束（completed/failed/cancelled，
 *  即「已完成」大类，失败/取消在组内以各自状态标出）一组；两组各自按创建
 *  时间倒序（新→旧）。不改动入参数组。 */
export interface SubagentRunGroups {
  running: SubagentRun[];
  completed: SubagentRun[];
}

export function groupRunsByLiveness(runs: readonly SubagentRun[]): SubagentRunGroups {
  const running: SubagentRun[] = [];
  const completed: SubagentRun[] = [];
  for (const run of runs) {
    if (run.status === "started" || run.status === "running") running.push(run);
    else completed.push(run);
  }
  const byNewest = (a: SubagentRun, b: SubagentRun): number => b.startedAt - a.startedAt;
  running.sort(byNewest);
  completed.sort(byNewest);
  return { running, completed };
}

/** 关联键仅在所属会话内唯一时有效。原始调用与续跑调用均可回到同一档案。 */
export function runByInvocation(state: SubagentRunsState | readonly SubagentRun[], sessionId: string | null, id: string) {
  if (!sessionId || !id) return;
  const matches = (Array.isArray(state) ? state : Object.values(state)).filter(run => run.parentSessionId === sessionId &&
    (run.parentInvocationId === id || run.invocationIds?.includes(id)));
  return matches.length === 1 ? matches[0] : undefined;
}

export interface TaskRowClue {
  invocationId?: string;
  title?: string;
  resultText?: string;
}

export function runForTaskRow(state: SubagentRunsState | readonly SubagentRun[], sessionId: string | null, clue: TaskRowClue) {
  return clue.invocationId ? runByInvocation(state, sessionId, clue.invocationId) : undefined;
}

export function filterHydrationEntries(state: SubagentRunsState, entries: readonly SubagentHistoryEntry[]) {
  return entries.filter(({ event }) => {
    const current = state[runKey(event.parentSessionId, event.childId)];
    return !current || current.partial;
  });
}

/** 只补缺的历史，实况和终态的归属不可由历史事件改写。 */
export function hydrateSubagentRuns(state: SubagentRunsState, entries: readonly SubagentHistoryEntry[]): SubagentRunsState {
  const latest = new Map<string, SubagentHistoryEntry>();
  const history: Record<string, SubagentRun> = {};
  const overlap = new Set<string>();
  const control = new Map<string, SubagentHistoryEntry>();
  for (const entry of filterHydrationEntries(state, entries)) {
    const { event, at } = entry;
    const key = runKey(event.parentSessionId, event.childId);
    // 在同一运行的首个实时持久化事件之前截断，交叠部分取实况（含实时审批信息）。
    // 运行登记独立于正文去重。即使最后一条是交叠行，也要按当前调用身份采纳宿主核验。
    if (entry.live && event.parentInvocationId && (event.status === "started" || event.status === "running")) {
      control.set(key, entry);
    }
    if (event.recordId && event.recordId === state[key]?.firstLiveRecord) overlap.add(key);
    if (overlap.has(key)) continue;
    const prior = history[key];
    const run = reduceSubagentRuns(prior ? { [key]: prior } : {}, archivedSubagentEvent(event), at)[key];
    if (!run || run === prior) continue;
    latest.set(key, entry);
    history[key] = run;
  }
  if (!latest.size) return state;
  const next = { ...state };
  for (const [key, { at, live, canCancel }] of latest) {
    const saved = history[key]!;
    const current = state[key];
    if (current) {
      const joined = current.parentInvocationId === saved.parentInvocationId;
      const authority = control.get(key);
      // 存活表只有摘要。归档可以补全详情，不能撤销较晚的续跑或实况终态。
      if (!joined && !current.resumed) continue;
      const ids = new Set([...(saved.invocationIds ?? []), ...(current.invocationIds ?? [])]);
      next[key] = {
        ...current, partial: undefined, firstLiveRecord: undefined, invocationIds: [...ids],
        canCancel: current.endedAt === undefined && !!current.parentInvocationId &&
          (authority?.event.parentInvocationId === current.parentInvocationId
            ? authority.canCancel === true : current.canCancel === true),
        phase: current.phase ?? (joined ? saved.phase : undefined),
        displayName: saved.displayName ?? current.displayName, agentType: saved.agentType ?? current.agentType,
        prompt: saved.prompt, startedAt: saved.startedAt,
        description: safeSubagentSummary(current.description || saved.description, [
          saved.prompt, current.prompt, ...[...saved.entries, ...current.entries]
            .flatMap(entry => entry.kind === "prompt" ? [entry.text] : []),
        ]),
        resumed: current.resumed ?? saved.resumed,
        entries: [...saved.entries, ...current.entries],
        text: saved.text + current.text,
        closedTextLength: (saved.closedTextLength ?? 0) + (current.closedTextLength ?? 0),
      };
    } else if (saved.endedAt === undefined && !live) {
      next[key] = { ...saved, endedAt: at, status: "cancelled", canCancel: false };
    } else {
      next[key] = { ...saved, canCancel: !!live && !!canCancel && !!saved.parentInvocationId && !saved.endedAt };
    }
  }
  return next;
}

/** 窗口重载时只恢复宿主核实仍存活的摘要；已收到的当前事件具有优先权。 */
export function seedLiveRuns(state: SubagentRunsState, live: readonly LiveSubagent[]): SubagentRunsState {
  let next = state;
  for (const item of live) {
    const key = runKey(item.parentSessionId, item.childId);
    if (!item.parentSessionId || !item.childId) continue;
    const current = next[key];
    if (current) {
      if (current.partial && current.parentInvocationId === item.parentInvocationId) {
        next = { ...next, [key]: {
          ...current, displayName: item.displayName ?? current.displayName, agentType: item.agentType ?? current.agentType,
          startedAt: item.startedAt, phase: current.phase ?? item.phase,
          canCancel: current.endedAt === undefined && !!item.parentInvocationId && item.canCancel === true,
        } };
      }
      continue;
    }
    const run = reduceSubagentRuns({}, { ...item, status: "started" }, item.startedAt)[key]!;
    next = { ...next, [key]: { ...run, status: item.status, partial: true } };
  }
  return next;
}

/** 运行时长三档：秒 / 分秒 / 小时分（运行中传 now 取活值，终态传 endedAt 定值）。 */
export function formatRunDuration(t: (key: string) => string, startedAt: number, end: number): string {
  const total = Math.max(0, Math.round((end - startedAt) / 1000));
  if (total < 60) return t("time.seconds").replace("{s}", String(total));
  if (total < 3_600) {
    return t("time.minutesSeconds")
      .replace("{m}", String(Math.floor(total / 60)))
      .replace("{s}", String(total % 60));
  }
  return t("time.hoursMinutes")
    .replace("{h}", String(Math.floor(total / 3_600)))
    .replace("{m}", String(Math.floor((total % 3_600) / 60)));
}

import type { SubagentLifecycleEvent } from "../../../shared/ipc";
import { appendRunEntries } from "./subagentTimeline";
import { reduceSubagentRuns, runKey, type SubagentRunsState } from "./subagentRuns";

/** 实况的逐事件累积：内容原地入档，只有结构、身份或时间线分段变化才更换引用。 */
export function accumulateSubagentRun(
  state: SubagentRunsState,
  event: SubagentLifecycleEvent,
  at: number = Date.now(),
): { state: SubagentRunsState; changed: boolean; structural: boolean } {
  const key = runKey(event.parentSessionId, event.childId);
  const existing = state[key];
  const structural = !existing || event.status !== existing.status ||
    (event.phase !== undefined && event.phase !== existing.phase) ||
    event.resumed === true || (event.displayName && event.displayName !== existing.displayName) ||
    (event.agentType && event.agentType !== existing.agentType) ||
    (event.parentInvocationId !== undefined && event.parentInvocationId !== existing.parentInvocationId) ||
    (event.canCancel !== undefined && event.canCancel !== existing.canCancel) || event.final !== undefined ||
    event.error !== undefined || (existing.partial && !existing.firstLiveRecord && !!event.recordId);
  if (!existing || structural) {
    const next = reduceSubagentRuns(state, event, at);
    return { state: next, changed: next !== state, structural: next !== state };
  }
  if (event.status === "started" || existing.endedAt !== undefined ||
      (existing.parentInvocationId && (event.parentInvocationId || existing.resumed) &&
        event.parentInvocationId !== existing.parentInvocationId)) {
    return { state, changed: false, structural: false };
  }
  if (!event.delta && !event.textSegment && !event.thinkingDelta && !event.thinkingSegment && !event.tool) {
    return { state, changed: false, structural: false };
  }
  existing.text = event.textSegment ? existing.text.slice(0, existing.closedTextLength ?? 0) + event.textSegment
    : event.delta ? existing.text + event.delta : existing.text;
  if (event.textSegment) existing.closedTextLength = (existing.closedTextLength ?? 0) + event.textSegment.length;
  // 纯正文增量复用时间线；思考、闭合段和工具会改变分段，需更换数组引用供详情重算。
  const timelineChanged = !!(event.thinkingDelta || event.thinkingSegment || event.textSegment || event.tool);
  const entries = timelineChanged ? [...existing.entries] : existing.entries;
  existing.entries = appendRunEntries(entries, event, at, existing.thinkingOpen === true, timelineChanged);
  existing.thinkingOpen = !!event.thinkingDelta && !event.thinkingSegment;
  return { state, changed: true, structural: false };
}

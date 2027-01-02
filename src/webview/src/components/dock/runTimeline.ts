import { runSections, type SubagentRunChunk } from "../../state/subagentTimeline";
import type { SubagentRun } from "../../state/subagentRuns";
import { runToolRow } from "../../state/subagentTools";
import { applyPendingBoundaries, visibleToolSegments, type StreamDisplayOptions } from "../chat/toolGrouping";
import { rowKeys } from "../chat/toolIdentityView";
import { runToolsToTimelineRows, type ToolRowModel } from "../chat/toolRows";
import { repeatedWriteIds } from "../chat/fileWritePresentation";

type TimelineSegment = Exclude<SubagentRunChunk, { kind: "tools" }> | { kind: "tools"; rows: ToolRowModel[] };

/** 轨迹与定位共用同一份投影。键不依赖折叠偏好或可见段的位置。
 *  归档、上一轮提示和身份有歧义的调用都没有仍在执行的依据。 */
export function runTimeline(run: SubagentRun, stream?: StreamDisplayOptions) {
  const sections = runSections(run.entries, stream?.showThinking);
  const rows: ToolRowModel[] = [];
  const segments: TimelineSegment[] = [];
  sections.forEach((section, index) => {
    const active = index === sections.length - 1 && (run.status === "running" || run.status === "started");
    const prefix = JSON.stringify([run.parentSessionId, run.childId, index]);
    const key = rowKeys();
    for (const part of section) {
      if (part.kind !== "tools") {
        if (part.text.trim()) segments.push(part);
        continue;
      }
      const tools = part.tools.map(item => {
        const row = runToolRow(item);
        return {
          ...row, rowKey: prefix + ":" + key(String(item.index), row.invocationId),
          standalone: item.tool.phase === "result", waiting: item.uncertain,
        };
      });
      const batch = applyPendingBoundaries(runToolsToTimelineRows(tools, active), active ? stream?.pendingInvocations : undefined);
      for (const row of batch) rows.push(row);
      for (const visible of visibleToolSegments(batch, stream?.showTodos)) {
        segments.push({ kind: "tools", rows: visible });
      }
    }
  });
  const duplicates = repeatedWriteIds(rows);
  for (const row of rows) if (row.invocationId && duplicates.has(row.invocationId)) row.ambiguousWrite = true;
  return { rows, segments };
}

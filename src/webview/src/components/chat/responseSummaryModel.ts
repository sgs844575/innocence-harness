import type { ChatMessage } from "../../../../shared/ipc";
import { messageTimeline } from "./messageTimeline";
import type { ToolRowModel } from "./toolRows";

export interface SummaryFile {
  path: string;
  rows: ToolRowModel[];
  additions: number;
  deletions: number;
}

/** Project a completed response without changing its durable message parts. */
export function turnSummary(message: ChatMessage, timeline?: ReturnType<typeof messageTimeline>) {
  if (message.streaming || message.completion?.aborted || message.completion?.finishReason !== "stop") return null;
  const { rows, segments } = timeline ?? messageTimeline(message);
  const conclusionIndex = segments.reduce((last, segment, index) =>
    segment.kind === "text" && segment.text.trim() !== "" ? index : last, -1);
  if (conclusionIndex < 1 || segments.slice(conclusionIndex + 1).some((segment) => segment.kind === "tools")) return null;
  if (rows.some((row) => row.running || row.waiting)) return null;
  const files = new Map<string, SummaryFile>();
  for (const row of rows) {
    if (row.isError || !row.filePath || !["tool.verb.edit", "tool.verb.write"].includes(row.verbKey)) continue;
    const file = files.get(row.filePath) ?? { path: row.filePath, rows: [], additions: 0, deletions: 0 };
    file.rows.push(row);
    file.additions += row.additions ?? 0;
    file.deletions += row.deletions ?? 0;
    files.set(file.path, file);
  }
  const commandCount = rows.filter((row) => row.verbKey === "tool.verb.bash").length;
  return { conclusionIndex, files: [...files.values()], commandCount, hasErrors: rows.some((row) => row.isError) };
}

import { writeDisplayPath, type WriteRecord } from "../../../../shared/fileWrites";
import type { ToolRowModel } from "./toolRows";

export type WriteKind = WriteRecord["kind"];

export function isFileMutation(row: ToolRowModel): boolean {
  return row.toolName === "Edit" && row.verbKey === "tool.verb.edit" ||
    row.toolName === "Write" && row.verbKey === "tool.verb.write";
}

/** 旧轨迹只认内置写工具的稳定失败句，不能从错误正文推断实时占用者。 */
export function writeKind(row: ToolRowModel, record?: WriteRecord): WriteKind | undefined {
  if (!isFileMutation(row)) return;
  if (record && row.invocationId && row.invocationId === record.actor.invocationId) return record.kind;
  if (!row.isError || row.cancelled) return;
  if (row.resultText?.startsWith("File in use. No changes written.")) return "busy";
  if (row.resultText?.startsWith("File changed. No changes written.")) return "changed";
}

export function successfulResult(row: ToolRowModel): boolean {
  return !row.isError && !row.cancelled && !row.running && !row.waiting;
}

/** 只有成功回执提供实际增减。普通失败仍可核查尝试过的修改，冲突不向文件预览投影候选内容。 */
export function projectFileChanges(row: ToolRowModel): ToolRowModel {
  if (!isFileMutation(row) || successfulResult(row)) return row;
  return {
    ...row, additions: undefined, deletions: undefined, diff: undefined,
    ...(row.diff && row.isError && !row.cancelled && !writeKind(row) ? { attemptedDiff: row.diff } : {}),
  };
}

export function relativeWritePath(path: string | undefined): string | undefined {
  return path && writeDisplayPath(path.replace(/^\.([/\\])/, ""));
}

/** 摘要、审批提示和展开回执使用同一相对路径，不用可能包含绝对路径的原参数回填。 */
export function writeDisplay(row: ToolRowModel, kind: WriteKind, relative: string | undefined, fallback: string): ToolRowModel {
  return {
    ...row, title: relative?.split("/").at(-1) || fallback, filePath: relative, detail: undefined,
    isError: kind !== "writing", running: kind === "writing", cancelled: false, waiting: false,
    additions: undefined, deletions: undefined, diff: undefined, attemptedDiff: undefined, resultText: undefined,
    permissionTarget: relative ? `${row.toolName} · write · ${relative}` : row.toolName,
    precheckTarget: relative,
  };
}

/** 重复的调用编号可以呈现各自的历史回执，但不能重复展示同一条实时证据。 */
export function repeatedWriteIds(rows: readonly ToolRowModel[]) {
  const seen = new Set<string>();
  const ambiguous = new Set<string>();
  for (const { invocationId } of rows) {
    if (!invocationId) continue;
    if (seen.has(invocationId)) ambiguous.add(invocationId);
    else seen.add(invocationId);
  }
  return ambiguous;
}

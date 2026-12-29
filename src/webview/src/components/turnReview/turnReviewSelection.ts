import type {
  TurnReviewApprovalFile, TurnReviewFile, TurnReviewHunk, TurnReviewPartSelection,
  TurnReviewResult, TurnReviewSelection,
} from "../../../../shared/turnReviewIpc";

// 选择只在本次读取的快照内有效。文件与区块是不同对象，不能借用历史 ref 或拼接命令标识。
export type ReviewTargets = ReadonlySet<TurnReviewFile | TurnReviewHunk>;
type Selection = Pick<TurnReviewSelection, "fileIds" | "parts">;

export function fileDecision(file: TurnReviewFile) {
  if (file.status === "accepted" || file.status === "restored") return file.status;
  if (file.hunks.some((hunk) => hunk.status === "restored")) return "partialRestored";
}

export function pendingFile(file: TurnReviewFile) {
  return !!file.id && (file.status === "pending" || file.status === "conflict");
}

export function hasHunkActions(file: TurnReviewFile) {
  return !!file.id && file.change === "modified" && file.kind === "text" &&
    file.hunks.length > 1 && file.hunks.some((part) => part.id);
}

export function selectable(file: TurnReviewFile, hunk?: TurnReviewHunk) {
  if (!pendingFile(file)) return false;
  if (hunk) return !!hunk.id && !hunk.status && hasHunkActions(file) && file.hunks.includes(hunk);
  return !file.hunks.some((part) => part.status);
}

export function reopenSelection(file: TurnReviewFile, hunk?: TurnReviewHunk): Selection | undefined {
  if (!file.id) return;
  if (!hunk) return file.status === "accepted" ? { fileIds: [file.id] } : undefined;
  if (!pendingFile(file) && file.status !== "accepted") return;
  if (hunk.status !== "accepted" || !hunk.id || !hasHunkActions(file) || !file.hunks.includes(hunk)) return;
  return { fileIds: [], parts: [{ fileId: file.id, hunkIds: [hunk.id] }] };
}

export function toggleTarget(selected: ReviewTargets, file: TurnReviewFile, hunk?: TurnReviewHunk): ReviewTargets {
  if (!selectable(file, hunk)) return selected;
  const next = new Set(selected);
  if (!next.delete(hunk ?? file)) {
    if (hunk) next.delete(file);
    else for (const part of file.hunks) next.delete(part);
    next.add(hunk ?? file);
  }
  return next;
}

/** 同时生成发给宿主的引用和需核对的审批明细。每个文件的区块都按原始差异排序。 */
export function reviewSelection(files: TurnReviewFile[], selected: ReviewTargets, visible: (file: TurnReviewFile) => boolean) {
  const fileIds: string[] = [];
  const parts: TurnReviewPartSelection[] = [];
  const expected: TurnReviewApprovalFile[] = [];
  let hidden = 0;
  let conflict = false;
  let count = 0;
  for (const file of files) {
    if (!file.id || !pendingFile(file)) continue;
    const { path, change } = file;
    let size = 1;
    if (selected.has(file) && selectable(file)) {
      fileIds.push(file.id);
      expected.push({ path, change });
    } else {
      const hunkIds: string[] = [];
      const hunks: NonNullable<TurnReviewApprovalFile["hunks"]> = [];
      file.hunks.forEach((hunk, index) => {
        if (!selected.has(hunk) || !hunk.id || !selectable(file, hunk)) return;
        hunkIds.push(hunk.id);
        hunks.push({ index: index + 1, line: hunk.newStart });
      });
      if (!hunkIds.length) continue;
      size = hunkIds.length;
      parts.push({ fileId: file.id, hunkIds });
      expected.push({ path, change, hunks });
    }
    count += size;
    if (!visible(file)) hidden += size;
    if (file.status === "conflict") conflict = true;
  }
  const request: Selection = parts.length ? { fileIds, parts } : { fileIds };
  const kind = !parts.length ? "file" : fileIds.length ? "mixed" : "hunk";
  return { request, expected, hidden, conflict, kind, valid: count > 0 && count === selected.size };
}

export function matchesApproval(response: Extract<TurnReviewResult, { state: "approval" }>, expected: TurnReviewApprovalFile[]) {
  if (!response.ticket || !response.workspaceRoot || !Array.isArray(response.files) ||
      !expected.length || response.files.length !== expected.length) return false;
  const byPath = new Map(expected.map((file) => [file.path, file]));
  for (const file of response.files) {
    const target = byPath.get(file?.path);
    if (!target || target.change !== file.change) return false;
    byPath.delete(file.path);
    const hunks = file.hunks;
    if (!target.hunks) {
      if (hunks !== undefined) return false;
      continue;
    }
    if (!Array.isArray(hunks) || hunks.length !== target.hunks.length ||
        target.hunks.some(({ index, line }, i) => index !== hunks[i]?.index || line !== hunks[i]?.line)) return false;
  }
  return true;
}

import { createHash } from "node:crypto";
import { TaskCommandError, type TaskApplyFile, type TaskFilePatch } from "./command-ports";
import type { TaskCommandDeps } from "./command-types";
import type { TaskEvent } from "./events";
import { fingerprintHunk } from "./review";

/** 使用本次计算的偏移，旧请求只提供标识。不能通过搜索相同文本猜测位置。 */
export async function prepareRestore(
  deps: TaskCommandDeps,
  request: { taskId: string; hunkRef: string },
  root: string,
  patches: TaskFilePatch[],
  events: readonly TaskEvent[],
): Promise<TaskApplyFile> {
  const matches = patches.flatMap((patch) =>
    patch.hunks.filter((hunk) => hunk.ref === request.hunkRef).map((hunk) => ({ patch, hunk })));
  if (!matches.length) throw new TaskCommandError("hunk-not-found", `hunk not found: ${request.hunkRef}`);
  const { patch, hunk } = matches[0]!;
  const { path, before, after } = patch;
  const conflict = () => new TaskCommandError("apply-conflict", `restore conflict at ${path}`);
  if (matches.length !== 1 || path !== hunk.path || path !== before.path || path !== after.path ||
      before.exists !== (before.hash !== null) || after.exists !== (after.hash !== null) ||
      fingerprintHunk(hunk) !== hunk.ref) throw conflict();
  const attribution = deps.attribution.decisions(events).find((item) => item.path === path);
  if (attribution && attribution.status !== "pending-review") throw conflict();

  const current = await deps.workspace.read(root, path);
  const expectedHash = current === null ? null : createHash("sha256").update(current).digest("hex");
  if (expectedHash !== after.hash) throw conflict();
  if (hunk.fileChange) {
    // 只认租约内重扫的唯一整文件决策。恢复删除和修改前先核验检查点对象。
    if (patch.hunks.length !== 1 || hunk.location || hunk.fileChange.beforeHash !== before.hash ||
        hunk.fileChange.afterHash !== after.hash || before.hash === after.hash) throw conflict();
    if (before.hash !== null) {
      const original = await deps.store.getObject(request.taskId, before.hash).catch(() => null);
      if (!original || createHash("sha256").update(original).digest("hex") !== before.hash) throw conflict();
    }
    return { path, expectedHash, restoreHash: before.hash };
  }
  const location = hunk.location;
  if (!location || patch.binary || location.baseHash !== before.hash || location.afterExists !== after.exists) throw conflict();
  const bytes = current ?? new Uint8Array();
  const start = location.afterOffset;
  const removed = Buffer.from(hunk.after, location.encoding);
  const end = start + removed.length;
  if (!Number.isSafeInteger(start) || start < 0 || end > bytes.length ||
      !removed.equals(bytes.subarray(start, end))) throw conflict();

  if (!before.exists) {
    // 撤回新文件仅在所选区块精确覆盖整个文件时才允许删除。
    if (start !== 0 || end !== bytes.length || hunk.before !== "" || !after.exists) throw conflict();
    return { path, expectedHash, restoreHash: null };
  }
  const restored = Buffer.concat([bytes.subarray(0, start), Buffer.from(hunk.before, location.encoding), bytes.subarray(end)]);
  const restoreHash = await deps.store.putObject(request.taskId, restored);
  if (!after.exists && restoreHash !== before.hash) throw conflict();
  return { path, expectedHash, restoreHash };
}

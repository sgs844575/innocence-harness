import type { TaskChangesResponse, TaskGetResponse, TaskHunkDto, TaskIpcApi } from "../../../../../shared/taskIpc";
import type { AutomationTaskReviewProps } from "../contracts";

type Location = AutomationTaskReviewProps["location"];
type Reader = Pick<TaskIpcApi, "getTask" | "changes">;
type Reason = NonNullable<TaskHunkDto["fileChange"]>["reason"];

export interface ReviewFile {
  path: string;
  additions: number;
  deletions: number;
  hunks: Pick<TaskHunkDto, "before" | "after">[];
  reason?: Reason;
  conflict: boolean;
}

function lines(text: string) {
  let count = text && !text.endsWith("\n") ? 1 : 0;
  for (let index = text.indexOf("\n"); index !== -1; index = text.indexOf("\n", index + 1)) count++;
  return count;
}

/** 路径与区块必须来自同一份任务变更。整文件项目不含原文，不能用上下文凑出差异。 */
export function reviewFiles(input: TaskChangesResponse) {
  if (!Array.isArray(input.changedFiles) || !Array.isArray(input.hunks)) throw new Error("Invalid task changes");
  const files = new Map<string, ReviewFile>();
  let partial = false;
  for (const path of input.changedFiles) {
    if (typeof path !== "string" || !path || files.has(path)) {
      partial = true;
      continue;
    }
    files.set(path, { path, additions: 0, deletions: 0, hunks: [], conflict: false });
  }
  for (const hunk of input.hunks) {
    const file = files.get(hunk?.path);
    if (!file || file.reason) {
      partial = true;
      continue;
    }
    if (hunk.status === "conflict") file.conflict = true;
    if (hunk.fileChange) {
      const { reason } = hunk.fileChange;
      if (!["binary", "large", "empty", "no-text"].includes(reason) || file.hunks.length) partial = true;
      else file.reason = reason;
      continue;
    }
    const { before, after } = hunk;
    if (typeof before !== "string" || typeof after !== "string" || (!before && !after)) {
      partial = true;
      continue;
    }
    file.additions += lines(after);
    file.deletions += lines(before);
    file.hunks.push({ before, after });
  }
  const rows = [...files.values()];
  return { files: rows, partial: partial || rows.some((file) => !file.reason && !file.hunks.length) };
}

export type TaskReviewResult =
  | { phase: "stale" | "failed" }
  | ({ phase: "ready" } & ReturnType<typeof reviewFiles>);

function matches(task: TaskGetResponse, location: Location) {
  return task?.taskId === location.taskId && task.sessionId === location.sessionId && task.activeRouteId === location.routeId;
}

export async function readTaskReview(
  ports: Reader, location: Location, current: () => boolean,
): Promise<TaskReviewResult | undefined> {
  try {
    const { taskId, routeId } = location;
    const before = await ports.getTask({ taskId });
    if (!current()) return;
    if (!matches(before, location)) return { phase: "stale" };
    const version = before.version;
    const changes = await ports.changes({ taskId, routeId });
    if (!current()) return;
    const after = await ports.getTask({ taskId });
    if (!current()) return;
    if (!matches(after, location) || version !== after.version) return { phase: "stale" };
    return { phase: "ready", ...reviewFiles(changes) };
  } catch {
    if (current()) return { phase: "failed" };
  }
}

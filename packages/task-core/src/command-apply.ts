/**
 * Apply/restore command bodies of the TaskCommandService (split out of
 * command-service.ts). Both multi-file writes into user-visible workspaces
 * run under the durable apply journal (storeBackedApplyJournal) — a mid-batch
 * crash leaves a rollback record the task-workspace recovery engine consumes.
 */
import { createHash } from "node:crypto";
import { hunkReviewedEvent } from "./events";
import type { TaskEvent } from "./events";
import type { TaskIdClock } from "./ports";
import type { TaskState } from "./reducer";
import type { TaskApplyConflict, TaskApplyJournalHook, TaskCommandStore } from "./command-ports";
import { TaskCommandError } from "./command-ports";
import type { TaskCommandDeps } from "./command-types";
import { appendDurable, assertVersion, patchesOf, reviewedPatches } from "./command-shared";
import { prepareRestore } from "./restore-hunk";
import { isIsolatedRoute, resolveApplyTarget } from "./apply-target";

/**
 * Store-backed durable apply-journal hook: journals land in the task's
 * private apply-journal/ directory (writeArtifact writes storage-relative),
 * pre-transaction bytes back up into the task CAS — exactly what
 * task-workspace's recoverApplyJournals engine reads on restart recovery.
 * Exported so hosts and tests construct the identical hook.
 */
export function storeBackedApplyJournal(
  store: Pick<TaskCommandStore, "writeArtifact" | "putObject" | "getObject">,
  taskId: string,
): TaskApplyJournalHook {
  return {
    write: (journal) =>
      store.writeArtifact(taskId, `apply-journal/${journal.transactionId}.json`, JSON.stringify(journal)),
    async backup(path, bytes) {
      const expected = createHash("sha256").update(bytes).digest("hex");
      const key = await store.putObject(taskId, bytes);
      // 去重命中并不证明旧对象未损坏。核验备份内容后才能允许覆盖工作区。
      const stored = key === expected ? await store.getObject(taskId, key).catch(() => null) : null;
      if (!stored || createHash("sha256").update(stored).digest("hex") !== expected) {
        throw new TaskCommandError("apply-conflict", `Backup verification failed: ${path}`);
      }
      return key;
    },
  };
}

/** 租约内重新定位所选区块，将修改后的完整字节交给持久事务。 */
export async function restoreHunk(
  deps: TaskCommandDeps,
  clock: TaskIdClock,
  request: {
    taskId: string;
    routeId: string;
    hunkRef: string;
    expectedVersion: string;
  },
  context: { events: TaskEvent[]; state: TaskState; workspaceKey: string },
): Promise<void> {
  assertVersion(request.expectedVersion, context.events);
  const route = context.state.routes.get(request.routeId);
  if (route === undefined) {
    throw new TaskCommandError("route-not-found", `route not found: ${request.routeId} in task ${request.taskId}`);
  }
  const target = await resolveApplyTarget(deps, request.taskId, context.state, route, "restore");
  if (target.workspaceKey !== context.workspaceKey) throw new TaskCommandError("apply-conflict", "Restore target changed");
  const patches = await patchesOf(deps, request.taskId, context.state, route);
  const file = await prepareRestore(deps, request, route.workspaceRoot, patches, context.events);
  const result = await deps.git.applyAccepted({
    mode: "baseline",
    root: target.root,
    ...(target.projectPath !== undefined && { projectPath: target.projectPath }),
    files: [file],
    readContent: (hash) => deps.store.getObject(request.taskId, hash),
    // Journaled: restore reverts user-workspace bytes; a mid-batch death
    // must leave a rollback record the recovery engine can replay.
    journal: storeBackedApplyJournal(deps.store, request.taskId),
  });
  if (result.conflicts.length > 0) {
    throw new TaskCommandError("apply-conflict", `restore conflict at ${result.conflicts[0]!.path}`, result.conflicts);
  }
  if (!result.applied.includes(file.path)) {
    throw new TaskCommandError("apply-conflict", `restore did not apply: ${file.path}`);
  }
  await appendDurable(deps, request.taskId, [
    hunkReviewedEvent({ routeId: request.routeId, hunkRef: request.hunkRef, status: "restored", clock }),
  ]);
}

/**
 * applyAccepted(): writes every fully-accepted file of the route into the
 * ORIGINAL user workspace (isolated) or confirms the review (baseline).
 * The workspace lease covers the ACTUAL write target; the write loop runs
 * under the durable journal; dryRun routes to preflight only.
 */
export async function applyAcceptedFiles(
  deps: TaskCommandDeps,
  taskId: string,
  routeId: string,
  options: { dryRun?: boolean } | undefined,
  context: { events: TaskEvent[]; state: TaskState; workspaceKey: string },
): Promise<{ applied: string[]; conflicts: TaskApplyConflict[] }> {
  const state = context.state;
  const route = state.routes.get(routeId);
  if (route === undefined) {
    throw new TaskCommandError("route-not-found", `route not found: ${routeId} in task ${taskId}`);
  }
  const target = await resolveApplyTarget(deps, taskId, state, route, "apply");
  if (target.workspaceKey !== context.workspaceKey) throw new TaskCommandError("apply-conflict", "Apply target changed");
  const patches = await reviewedPatches(deps, taskId, state, route, context.events);
  const hunks = patches.flatMap((patch) => patch.hunks);
  const unreviewed = hunks.filter((hunk) => hunk.status !== "accepted" && hunk.status !== "restored");
  if (unreviewed.length > 0) {
    throw new TaskCommandError("completion-gate", "completion gate", {
      gate: { unreviewedChanges: unreviewed.length },
    });
  }
  const excluded = new Set(deps.attribution.decisions(context.events)
    .filter((decision) => decision.status === "excluded").map((decision) => decision.path));
  const accepted = patches.filter((patch) =>
    !excluded.has(patch.path) && patch.hunks.length > 0 && patch.hunks.every((hunk) => hunk.status === "accepted"));
  for (const patch of accepted) {
    if (patch.hunks[0]?.fileChange && await deps.workspace.hash(route.workspaceRoot, patch.path) !== patch.after.hash) {
      throw new TaskCommandError("apply-conflict", `reviewed file changed: ${patch.path}`);
    }
  }
  if (!isIsolatedRoute(state, route)) {
    return { applied: options?.dryRun ? [] : accepted.map((patch) => patch.path), conflicts: [] };
  }
  const contentPath = new Map(accepted.map((patch) => [patch.after.hash, patch.path]));
  const input = {
    mode: "isolated" as const,
    root: target.root,
    ...(target.projectPath !== undefined && { projectPath: target.projectPath }),
    files: accepted.map((patch) => ({
      path: patch.path,
      baseHash: patch.before.hash,
      incomingHash: patch.after.hash,
    })),
    readContent: async (hash: string) => {
      const relativePath = contentPath.get(hash);
      if (relativePath === undefined) throw new Error(`apply content not found: ${hash}`);
      const bytes = await deps.workspace.read(route.workspaceRoot, relativePath);
      if (bytes === null) throw new Error(`apply content unreadable: ${relativePath}`);
      return bytes;
    },
    // Journaled: the isolated apply writes into the ORIGINAL user
    // workspace; a mid-batch death must leave a rollback record instead
    // of a partially applied workspace with no trace (see apply-journal).
    journal: storeBackedApplyJournal(deps.store, taskId),
  };
  if (options?.dryRun) {
    const report = await deps.git.preflightApply(input);
    return { applied: [], conflicts: report.conflicts };
  }
  const result = await deps.git.applyAccepted(input);
  return { applied: result.applied, conflicts: result.conflicts };
}

/**
 * Lease-target resolution for applyAccepted BEFORE acquiring: isolated
 * apply's write target is the ORIGINAL user workspace (baseline root), not
 * the route worktree — that root is what the workspace lease must cover.
 */
export async function applyWorkspaceKey(
  deps: TaskCommandDeps,
  taskId: string,
  routeId: string,
  state: TaskState,
): Promise<string> {
  const route = state.routes.get(routeId);
  if (route === undefined) {
    throw new TaskCommandError("route-not-found", `route not found: ${routeId} in task ${taskId}`);
  }
  return (await resolveApplyTarget(deps, taskId, state, route, "apply")).workspaceKey;
}

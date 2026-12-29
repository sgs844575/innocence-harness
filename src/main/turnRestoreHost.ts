import fs from "node:fs/promises";
import path from "node:path";
import { checkedFilePath, openSecureStorage } from "@innocenceharness/secure-storage-node";
import { createGitAdapter } from "@innocenceharness/task-git";
import { createWorkspaceWriteLock, workspaceLockRelativePath } from "@innocenceharness/task-workspace";
import type { TurnReviewCommand, TurnReviewQuery, TurnReviewResult } from "../shared/turnReviewIpc";
import { sessionScratchDir } from "./sessionScratch";
import { turnReviews } from "./sessions";
import { createTurnRestorePolicy, type TurnRestorePolicyPorts } from "./turnRestorePolicy";
import { createTurnRestoreService, type TurnRestorePorts } from "./turnRestore";
import { queryTurnReview, resolveTurnReview } from "./turnReviewQuery";
import { filterTurnReview, turnReviewBoundary, type TurnReviewRoots } from "./turnReviewBoundary";

interface Options extends TurnRestorePolicyPorts, TurnReviewRoots {
  fallbackRoot(): string;
  unavailable(sessionId: string): boolean;
}

/** 单独的会话写锁命名空间。不会创建任务或使用工作区里的锁文件。 */
export function workspaceLease(dataRoot: () => string, signal: AbortSignal): TurnRestorePorts["withWorkspace"] {
  return async (workspace, run) => {
    const base = dataRoot();
    const root = path.join(base, "turn-review");
    await checkedFilePath(base, "turn-review/temp/.check");
    const storage = await openSecureStorage(root, { dirs: [] });
    const key = await fs.realpath(workspace);
    if (key !== workspace) throw new Error("Workspace changed");
    await checkedFilePath(root, workspaceLockRelativePath(key));
    const lease = await createWorkspaceWriteLock(storage, "reject").acquire(key, { taskId: "turn-review", routeId: "main" }, signal);
    try {
      return await run();
    } finally {
      await lease[Symbol.asyncDispose]();
    }
  };
}

export function createTurnRestoreHost(options: Options) {
  const policy = createTurnRestorePolicy(options);
  const closing = new AbortController();
  const writes = new Map<string, Promise<TurnReviewResult>>();
  const transitions = new Set<{ sessionId?: string }>();
  const busy = (sessionId?: string) => sessionId === undefined ? writes.size > 0 : writes.has(sessionId);
  const transitioning = (id: string) => [...transitions].some(({ sessionId }) => sessionId === undefined || sessionId === id);
  const inactive = (id: string) => closing.signal.aborted || options.unavailable(id) || transitioning(id);
  const ports: TurnRestorePorts = {
    async current(query, record) {
      try {
        const { session, turnId, failed, inherited } = resolveTurnReview(query);
        if (failed || inherited || inactive(session.id) || session.id !== record.sessionId ||
            !turnId || turnId !== record.turnId || record.routeId !== "main") return false;
        const workspace = session.workspaceRoot || options.fallbackRoot() || sessionScratchDir(session.id);
        if (!workspace || !path.isAbsolute(workspace) || !(await fs.lstat(workspace)).isDirectory()) return false;
        const boundary = await turnReviewBoundary(options, { sessionId: session.id, workspaceRoot: workspace });
        return boundary?.workspaceRoot === record.workspaceRoot && !inactive(session.id);
      } catch {
        return false;
      }
    },
    async withRecord(query, use) {
      const { session, turnId, failed, inherited } = resolveTurnReview(query);
      if (!turnId || failed || inherited || inactive(session.id)) return null;
      const archive = turnReviews();
      if (!archive) return null;
      return archive.read(session.id, turnId, use);
    },
    async permit(record, paths, phase) {
      const allowed = async () => {
        const boundary = await turnReviewBoundary(options, record);
        if (!boundary || boundary.workspaceRoot !== record.workspaceRoot) return false;
        for (const name of paths) if (!await boundary.allows(name)) return false;
        return true;
      };
      // 查询、对照和每轮审批均取实时路径。策略检查等待期间发生切根时不再放行。
      return await allowed() && await policy(record, paths, phase) && await allowed();
    },
    withWorkspace: workspaceLease(options.dataRoot, closing.signal),
    apply: createGitAdapter().applyAccepted,
  };
  const service = createTurnRestoreService(ports);
  return {
    query: (query: TurnReviewQuery) => queryTurnReview(
      query, (scope, record, view, store) => service.decorate(scope, record, view, store),
      (record) => filterTurnReview(options, record),
    ),
    busy, transitioning,
    /** 任务查找与数据根迁移均为异步操作，从进入到完成期间都不能启动新的还原。 */
    async transition<T>(sessionId: string | undefined, operation: () => Promise<T>): Promise<T> {
      if (busy(sessionId)) throw new Error("File restoration in progress");
      const token = { sessionId };
      transitions.add(token);
      try {
        return await operation();
      } finally {
        transitions.delete(token);
      }
    },
    discard: (owner: number) => service.discard(owner),
    async command(owner: number, request: TurnReviewCommand): Promise<TurnReviewResult> {
      if (closing.signal.aborted) return { state: "error", reason: "unavailable" };
      const approving = request?.action === "answer" && request.approve === true;
      // 接受和重新审查只更新私有记录，也需要与删除、重发、切根以及同轮的其他提交互斥。
      const mutating = approving || request?.action === "accept" || request?.action === "reopen";
      const session = request?.sessionId;
      if (mutating && writes.has(session)) return { state: "error", reason: "stale" };
      try {
        const operation = service.command(owner, request);
        if (mutating) writes.set(session, operation);
        return await operation;
      } catch {
        return { state: "error", reason: approving ? "uncertain" : "unavailable" };
      } finally {
        if (mutating) writes.delete(session);
      }
    },
    async dispose() {
      closing.abort();
      service.dispose();
      await Promise.allSettled(writes.values());
    },
  };
}

export type TurnRestoreHost = ReturnType<typeof createTurnRestoreHost>;

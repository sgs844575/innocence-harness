import fs from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { taskWorktreePath } from "@innocenceharness/task-core";
import { checkedWorktreePath } from "@innocenceharness/task-git";
import type { PluginFactoryContext } from "@innocenceharness/harness-electron";
import type { InspectInstructions } from "@innocenceharness/plugin-instructions/inspection";
import type { InstructionRootKind, InstructionSessionRef } from "../../shared/workspaceInstructionsIpc";
import type { Session } from "../../shared/ipc";
import type { TaskHandle } from "../taskRuntimeBridge";
import { projectRootForRules, sessionScratchDir } from "../sessionScratch";
import { turnReviewBoundary, type TurnReviewRoots } from "../turnReviewBoundary";
import { workspaceLease } from "../turnRestoreHost";
import { instructionPath } from "./scope";
import type { InstructionRoute } from "./evidence";

type Binding = { taskId: string; routeId: string };
export interface InstructionOwnerPorts extends TurnReviewRoots {
  session(id: string): Session | undefined;
  verified(session: Session): boolean;
  worktreeDir(): string;
  ready(id: string): boolean;
  persistedTask(id: string): boolean;
  binding(id: string): Binding | undefined;
  task(taskId: string, routeId: string): TaskHandle | undefined;
  fallback(): string;
  blocked(id: string): boolean;
  inspector(root: string): Promise<InspectInstructions | "disabled" | "unavailable">;
}

export interface InstructionOwner extends InstructionRoute {
  root: string;
  kind: InstructionRootKind;
  binding?: Binding;
  task?: TaskHandle;
  started: boolean;
}

/** 运行时自身解析出的根不受后来切换的设置影响。 */
export function injectionKind(context: PluginFactoryContext, session: Session): InstructionRootKind {
  if (context.taskId) return "task";
  if (!projectRootForRules(context.workspaceRoot)) return "temporary";
  if (session.workspaceRoot && !path.relative(context.workspaceRoot, session.workspaceRoot)) return "bound";
  return "configured";
}

export function resolveOwner(ports: InstructionOwnerPorts, ref: InstructionSessionRef): InstructionOwner | undefined {
  if (!ports.ready(ref.sessionId)) return;
  const { sessionId, createdAt } = ref;
  const s = ports.session(sessionId);
  if (!s || s.id !== sessionId || s.createdAt !== createdAt || !ports.verified(s)) return;
  const binding = ports.binding(sessionId);
  const { taskId, routeId } = binding ?? { taskId: "", routeId: "main" };
  const task = binding && ports.task(taskId, routeId);
  if (binding) {
    if (!task || !taskId || !routeId || task.sessionId !== sessionId ||
        task.taskId !== taskId || task.routeId !== routeId || !task.workspaceRoot) return;
  } else if (ports.persistedTask(sessionId)) return;
  const configured = ports.fallback();
  const raw = task?.workspaceRoot || s.workspaceRoot || configured || sessionScratchDir(sessionId);
  if (!raw || !path.isAbsolute(raw) || raw.includes("\0")) return;
  const kind = task ? "task" : !projectRootForRules(raw) ? "temporary" : s.workspaceRoot ? "bound" : "configured";
  return { sessionId, createdAt, routeId, taskId, root: path.resolve(instructionPath(raw)), kind, binding, task, started: s.messageCount > 0 };
}

export function ownsRoot(ports: InstructionOwnerPorts, owner: InstructionOwner) {
  try {
    const current = resolveOwner(ports, owner);
    return !!current && owner.root === current.root && owner.kind === current.kind && owner.task === current.task &&
      owner.binding === current.binding && owner.taskId === current.taskId && owner.routeId === current.routeId;
  } catch { return false; }
}

export async function allowedRoot(ports: InstructionOwnerPorts, owner: InstructionOwner) {
  let id = owner.sessionId;
  if (!projectRootForRules(owner.root)) {
    // 分叉可以沿用暂存根。必须沿已登记的同根血缘确认归属，不能仅凭目录名称放行。
    const visited = new Set<string>();
    while (instructionPath(sessionScratchDir(id) ?? "") !== owner.root) {
      if (visited.has(id)) return false;
      visited.add(id);
      const session = ports.session(id);
      if (!session?.forkedFrom || !ports.verified(session) || instructionPath(session.workspaceRoot ?? "") !== owner.root) return false;
      id = session.forkedFrom.sessionId;
    }
  }
  const boundary = await turnReviewBoundary(ports, { sessionId: id, workspaceRoot: owner.root });
  if (boundary) return ownsRoot(ports, owner);
  if (owner.task?.workspaceKind !== "git") return false;
  // 只有真实任务登记的独立工作树允许位于受管存储下，普通基线路由不能借此放宽。
  const storage = instructionPath(ports.worktreeDir());
  const possible = [taskWorktreePath(storage, owner.taskId, owner.routeId)];
  if (owner.task.mode === "isolated") possible.push(taskWorktreePath(storage, owner.taskId));
  for (const base of possible) {
    const rel = path.relative(base, owner.root);
    if (rel === ".." || rel.startsWith(".." + path.sep) || path.isAbsolute(rel)) continue;
    await checkedWorktreePath(storage, owner.root);
    const marker = await fs.lstat(path.join(base, ".git"));
    return marker.isFile() && marker.nlink === 1 && ownsRoot(ports, owner);
  }
  return false;
}

export async function withInstructionLease<T>(
  ports: InstructionOwnerPorts, owner: InstructionOwner, signal: AbortSignal, run: () => Promise<T>,
) {
  const { sessionId, task, taskId, routeId, root } = owner;
  const check = () => {
    if (signal.aborted || !ownsRoot(ports, owner) || ports.blocked(sessionId)) throw new Error("Workspace unavailable");
  };
  check();
  const canonical = await fs.realpath(root);
  if (!task) {
    return workspaceLease(ports.dataRoot, signal)(canonical, async () => { check(); return run(); });
  }
  const lease = await task.port.acquireMutationContext({
    invocationId: randomUUID(), toolName: "instruction-import", sessionId, taskId, routeId,
  }, signal, "reject");
  try {
    check();
    if (lease.taskId !== taskId || lease.routeId !== routeId || lease.workspaceKey !== canonical)
      throw new Error("Route changed");
    return await run();
  } finally { await lease[Symbol.asyncDispose](); }
}

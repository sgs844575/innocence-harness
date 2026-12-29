import { randomUUID } from "node:crypto";
import type { ApprovalBlock, ApprovalCommand, ApprovalResult, PendingApprovalView } from "../shared/pendingApprovalIpc";
import type { PendingRecoveryList, PendingRecoveryRef } from "../shared/pendingRecoveryIpc";
import type { ApprovalRecord } from "./pendingInputStore";
import { pendingInputs, requireSessionHistory, getSidebarState } from "./sessions";
import { workspaceIdentity } from "./pendingInputContext";
import { createApprovalJournal, type ApprovalJournalPorts } from "./pendingApprovalJournal";
import { approvalDigest, approvalListReader } from "./pendingApprovalHistory";
import { approvalListingPolicy } from "./turnRestorePolicy";
import { ApprovalFailure, requireApproval } from "./pendingApprovalProof";
import { applyPendingChange, preparePendingChange } from "./pendingApprovalCommit";

interface ServicePorts extends ApprovalJournalPorts {
  available(id: string): boolean;
  running(id: string): boolean;
  ordered<T>(id: string, work: () => Promise<T>): Promise<T>;
}

type Ticket = PendingRecoveryRef & { ticket: string; used: boolean };
const failure = (reason: ApprovalBlock): ApprovalResult => ({ ok: false, reason });

function exact(ref: PendingRecoveryRef, item: PendingRecoveryRef) {
  return ref.sessionId === item.sessionId && ref.id === item.id && ref.version === item.version;
}

function valid(input: ApprovalCommand) {
  if (!input || typeof input !== "object" || Array.isArray(input)) return false;
  const keys = ["sessionId", "id", "version", "action"];
  if (["cancel", "deny", "approve"].includes(input.action)) keys.push("ticket");
  else if (!["review", "remove", "reject"].includes(input.action)) return false;
  const values = Object.entries(input);
  return values.length === keys.length && values.every(([name, value]) =>
    keys.includes(name) && typeof value === "string" && value.length > 0 && value.length <= 128);
}

export function createPendingApprovalService(ports: ServicePorts) {
  const journal = createApprovalJournal(ports);
  const closing = new AbortController();
  const tickets = new Map<number, Ticket>();
  const discard = (owner: number) => { tickets.delete(owner); };
  function invalidate(sessionId?: string) {
    for (const [owner, ticket] of tickets) {
      if (sessionId === undefined || ticket.sessionId === sessionId) discard(owner);
    }
  }

  /** 会话与目录身份每次向宿主重取，既不采用客户端路径，也不沿用启动时的权限。 */
  function reason(item: ApprovalRecord): ApprovalBlock | undefined {
    if (item.state === "claimed") return "uncertain";
    if (item.state === "expired") return "expired";
    if (item.origin !== "main" || item.routeId !== "main" || item.taskId) return "origin";
    if (!item.proof) return "unsupported";
    const id = item.sessionId;
    try {
      if (closing.signal.aborted || ports.closing() || !ports.available(id)) return "unavailable";
      const session = requireSessionHistory(id);
      if (session.createdAt !== item.sessionCreatedAt || session.aux || getSidebarState().archived[id]) return "origin";
      const scope = ports.resolve(id);
      if (!scope.recoverable || scope.routeId !== "main" || scope.taskId || scope.background) return "origin";
      if (!session.workspaceRoot || scope.workspaceRoot !== item.workspaceRoot ||
          !item.workspaceId || workspaceIdentity(scope.workspaceRoot) !== item.workspaceId) return "workspace";
      if (ports.running(id)) return "active";
      if (ports.mode() !== item.proof.permissionMode) return "denied";
    } catch {
      return "unavailable";
    }
  }

  async function list(sessionId: string, inputs: PendingRecoveryList): Promise<PendingRecoveryList> {
    if (!inputs.ok) return inputs;
    try {
      const session = requireSessionHistory(sessionId);
      const store = pendingInputs()?.approvals;
      if (!store || session.aux) return inputs;
      const approvals: PendingApprovalView[] = [];
      const originalCall = approvalListReader(ports.dataRoot(), sessionId);
      let policy: ReturnType<typeof approvalListingPolicy> | undefined;
      let supported: boolean | undefined;
      for (const item of await store.list(sessionId)) {
        if (journal.live(item.id) || session.createdAt !== item.sessionCreatedAt) continue;
        const { id, version, createdAt, order, origin, tool, workspaceRoot, proof } = item;
        let blocked = reason(item);
        if (!blocked && proof) {
          try {
            const args = await originalCall(item);
            if (!args || (tool !== "Write" && tool !== "Edit")) blocked = "uncertain";
            else {
              // 同一会话只有原工作区的内置文件工具可复核。两种操作共用同一模块与规则快照。
              supported ??= !!await ports.planner(item, false);
              if (!supported) blocked = "unsupported";
              else {
                policy ??= approvalListingPolicy(ports, sessionId, workspaceRoot);
                const snapshot = await policy;
                if (approvalDigest(snapshot.version) !== proof.rulesVersion ||
                    !await snapshot.check(tool, proof.path, args)) blocked = "denied";
              }
            }
          } catch { blocked = "unavailable"; }
        }
        approvals.push({
          kind: "approval", sessionId, id, version, createdAt, order, source: origin, tool, workspaceRoot,
          ...(proof && { path: proof.path, change: proof.beforeHash === null ? "create" : tool === "Edit" ? "edit" : "replace" }),
          ...(blocked && { reason: blocked }),
        });
      }
      if (store !== pendingInputs()?.approvals || session !== requireSessionHistory(sessionId)) throw new Error();
      return approvals.length ? { ...inputs, approvals } : inputs;
    } catch {
      return { ok: false, reason: "unavailable" };
    }
  }

  async function command(owner: number, input: ApprovalCommand, current: () => boolean): Promise<ApprovalResult> {
    if (!valid(input) || !current() || closing.signal.aborted) return failure("stale");
    const { sessionId, id, version, action } = input;
    const ref = { sessionId, id, version };
    const existing = tickets.get(owner);
    if ("ticket" in input) {
      if (!existing || !exact(ref, existing) || existing.ticket !== input.ticket) return failure("stale");
      if (action === "cancel") {
        discard(owner);
        return { ok: true, action: "cancelled" };
      }
      if (existing.used) return failure("stale");
      existing.used = true;
    }
    const scope = action === "review" ? { ...ref, ticket: randomUUID(), used: false } : existing;
    if (action === "review") tickets.set(owner, scope!);
    const authorized = () => current() && !closing.signal.aborted && !ports.closing() && ports.available(sessionId) &&
      (!scope || action === "remove" || action === "reject" || tickets.get(owner) === scope);
    let keep = false;
    try {
      return await ports.ordered(sessionId, async (): Promise<ApprovalResult> => {
        const store = pendingInputs()?.approvals;
        const session = requireSessionHistory(sessionId);
        requireApproval(store && !session.aux && authorized(), "unavailable");
        const item = (await store.list(sessionId)).find((row) => exact(ref, row));
        requireApproval(item && item.sessionCreatedAt === session.createdAt && !journal.live(id), "stale");
        const live = () => authorized() && store === pendingInputs()?.approvals && session === requireSessionHistory(sessionId);
        requireApproval(live(), "stale");
        if (action === "remove" || action === "deny" || action === "reject") {
          if (action !== "remove") requireApproval(item.state === "waiting" && item.proof, "stale");
          requireApproval(await store.remove(ref, live), "stale");
          ports.changed(sessionId);
          return { ok: true, action: action === "remove" ? "removed" : "denied" };
        }
        const blocked = reason(item);
        if (blocked) return failure(blocked);
        const eligible = () => live() && !reason(item);
        if (action === "review") {
          const change = await preparePendingChange(ports, item, "preview");
          requireApproval(scope && eligible(), "stale");
          keep = true;
          return { ok: true, action: "review", ticket: scope.ticket, changes: change.changes };
        }
        requireApproval(action === "approve" && scope?.used, "stale");
        try {
          await applyPendingChange(ports, store, item, eligible, closing.signal);
          return { ok: true, action: "applied" };
        } finally {
          ports.changed(sessionId);
        }
      });
    } catch (error) {
      return failure(error instanceof ApprovalFailure ? error.reason : "unavailable");
    } finally {
      if (!keep && scope && tickets.get(owner) === scope && exact(ref, scope)) discard(owner);
    }
  }

  return {
    ...journal, list, command, discard, invalidate,
    dispose() { closing.abort(); tickets.clear(); },
  };
}

export type PendingApprovalService = ReturnType<typeof createPendingApprovalService>;

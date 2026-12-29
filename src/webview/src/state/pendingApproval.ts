import type { ApprovalBlock, ApprovalCommand, ApprovalResult, PendingApprovalView } from "../../../shared/pendingApprovalIpc";
import { api, hasBridge } from "../lib/ipc";

type Preview = Extract<ApprovalResult, { action: "review" }>;
type Send = (command: ApprovalCommand) => Promise<ApprovalResult>;
type Lease = { item: PendingApprovalView; ticket: string; send: Send };

const blocks = new Set<ApprovalBlock>([
  "unsupported", "origin", "expired", "uncertain", "workspace", "active",
  "conflict", "denied", "unavailable", "stale", "failed",
]);
const validText = (value: unknown): value is string => typeof value === "string" &&
  !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/.test(value);
const nonblank = (value: unknown): value is string => validText(value) && !!value.trim();
const validTicket = (value: unknown): value is string => nonblank(value) && value.length <= 128;

export function canReviewApproval(item: PendingApprovalView): boolean {
  return item.kind === "approval" && item.source === "main" && item.reason === undefined &&
    nonblank(item.workspaceRoot) && nonblank(item.path) &&
    (item.tool === "Edit" && item.change === "edit" ||
      item.tool === "Write" && (item.change === "replace" || item.change === "create"));
}

export function sameApprovalTarget(a: PendingApprovalView, b: PendingApprovalView): boolean {
  return a.sessionId === b.sessionId && a.id === b.id && a.version === b.version && a.source === b.source &&
    a.tool === b.tool && a.path === b.path && a.change === b.change && a.workspaceRoot === b.workspaceRoot;
}

export function validApprovalPreview(value: unknown): value is Preview {
  const result = value as Partial<Preview> | null;
  if (result?.ok !== true || result.action !== "review" || !validTicket(result.ticket) ||
      !Array.isArray(result.changes) || !result.changes.length) return false;
  // 只要有一处无法完整呈现，就不提供批准入口。
  for (const change of result.changes) {
    if (!change || !Number.isSafeInteger(change.oldStart) || change.oldStart < 1 ||
        !Number.isSafeInteger(change.newStart) || change.newStart < 1 ||
        !validText(change.before) || !validText(change.after) || change.before === change.after) return false;
  }
  return true;
}

function cancel({ send, item: { id, sessionId, version }, ticket }: Lease) {
  try {
    void send({ id, sessionId, version, ticket, action: "cancel" }).catch(() => {});
  } catch { /* 窗口已关闭，宿主同时按窗口撤回。 */ }
}

/** 只接受在本次会话内由原窗口核对的票据。预演正文留给面板，不作为提交依据。 */
export function createApprovalTickets() {
  const seen = new Set<string>();
  let generation = 0;
  let held: Lease | undefined;
  let applying: Lease | undefined;

  function close() {
    generation++;
    const lease = held ?? applying;
    held = applying = undefined;
    if (lease) cancel(lease);
  }

  function prepare(item: PendingApprovalView, action: ApprovalCommand["action"], ticket?: string) {
    const started = generation;
    const { sessionId, id, version } = item;
    const ref = { sessionId, id, version };
    let command: ApprovalCommand;
    let send: Send | undefined;
    if (action === "cancel" || action === "deny" || action === "approve") {
      if (!held || held.ticket !== ticket || !sameApprovalTarget(item, held.item)) return;
      command = { ...ref, action, ticket };
      send = held.send;
      if (action === "approve") applying = held;
      held = undefined;
    } else {
      if (held || applying || ticket !== undefined) return;
      if (action !== "review" && action !== "reject" && action !== "remove") return;
      const eligible = canReviewApproval(item);
      if (action === "remove" ? eligible : !eligible) return;
      command = { ...ref, action };
    }

    return async (): Promise<ApprovalResult> => {
      try {
        if (started !== generation) return { ok: false, reason: "stale" };
        if (!send && hasBridge()) send = api.pendingApprovalCommand;
        if (typeof send !== "function") return { ok: false, reason: "unavailable" };
        const result = await send(command);
        if (result?.ok === false && blocks.has(result.reason)) return { ok: false, reason: result.reason };
        if (action === "review") {
          if (result?.ok && result.action === "review" && validTicket(result.ticket)) {
            const lease = { send, item, ticket: result.ticket };
            const fresh = !seen.has(result.ticket);
            seen.add(result.ticket);
            if (fresh && generation === started && validApprovalPreview(result)) {
              held = lease;
              return { ok: true, action, ticket: result.ticket, changes: result.changes };
            }
            cancel(lease);
            if (generation !== started) return { ok: false, reason: "stale" };
          }
        } else {
          const expected = { cancel: "cancelled", approve: "applied", remove: "removed", deny: "denied", reject: "denied" } as const;
          if (result?.ok === true && result.action === expected[action]) return { ok: true, action: expected[action] };
        }
      } catch {
        // 不传递可能包含原始参数、本机路径的桥异常。明确决定的回执遗失时禁止重做。
      } finally {
        if (action === "approve") applying = undefined;
      }
      const reason = action === "review" || action === "cancel" ? "unavailable" :
        action === "remove" ? "failed" : "uncertain";
      return { ok: false, reason };
    };
  }

  return {
    prepare, close,
    busy: () => !!held || !!applying,
    reconcile(find: (id: string) => PendingApprovalView | undefined) {
      if (!held) return;
      const item = find(held.item.id);
      if (!item || !canReviewApproval(item) || !sameApprovalTarget(item, held.item)) close();
    },
  };
}

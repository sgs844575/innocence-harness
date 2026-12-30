import type { PermissionAsk } from "@innocenceharness/harness-electron";
import type { ChatPermissionEvent, PermissionChoice, PermissionResult, PermissionSource } from "../shared/ipc";
import type { PendingPermission, PendingPermissionRegistry, SavePermissionRule } from "./permissionActions";

export interface ApprovalLease {
  settle(kind: "allow" | "deny" | "cancel" | "shutdown"): Promise<boolean>;
}

export interface ApprovalLifecycle {
  open(sessionId: string, messageId: string, ask: PermissionAsk, canPublish?: () => boolean): Promise<ApprovalLease | undefined>;
  closing(): boolean;
  finished?(sessionId: string, messageId: string, invocationId: string): void;
}

type Answer = PermissionChoice | { response: "deny"; note: string };
type Interruption = "cancel" | "shutdown";
interface Waiting {
  sessionId: string;
  interrupt(kind: Interruption): void;
  done: Promise<Answer>;
}
interface Registration {
  closing: boolean;
  stop?: (sessionId: string) => void;
  waiting: Map<string, Waiting>;
}

// 公开清单仅含已登记的卡片。关闭时还需等待尚未公开的登记和已撤卡的异步结算。
const registrations = new WeakMap<PendingPermissionRegistry, Registration>();
function registration(pending: PendingPermissionRegistry) {
  let owner = registrations.get(pending);
  if (!owner) {
    owner = { closing: false, waiting: new Map() };
    registrations.set(pending, owner);
  }
  return owner;
}

function interruptPending(pending: PendingPermissionRegistry, sessionId?: string) {
  const owner = registration(pending);
  const kind = sessionId === undefined ? "shutdown" : "cancel";
  if (kind === "shutdown") owner.closing = true;
  const targets = [...owner.waiting.values()].filter((item) => sessionId === undefined || item.sessionId === sessionId);
  for (const target of targets) target.interrupt(kind);
  // 兼容直接注入登记表、由原宿主自己管理的同步询问。
  for (const [id, entry] of pending) {
    if (sessionId !== undefined && entry.sessionId !== sessionId) continue;
    entry.finish("deny");
    if (pending.get(id) === entry) pending.delete(id);
  }
  return targets;
}

export function cancelPendingAsks(pending: PendingPermissionRegistry, sessionId: string): void {
  interruptPending(pending, sessionId);
}

export async function shutdownPendingAsks(pending: PendingPermissionRegistry, stop?: (sessionId: string) => void): Promise<void> {
  const owner = registration(pending);
  if (stop) owner.stop = stop;
  const sessions = new Set([...pending.values()].map((entry) => entry.sessionId));
  const closing = interruptPending(pending);
  // 登记尚未公开、卡片撤回后仍在落盘时也有活跃回合。必须在拒绝返回运行时前同步中止。
  for (const item of closing) sessions.add(item.sessionId);
  for (const session of sessions) owner.stop?.(session);
  await Promise.all(closing.map((item) => item.done));
}

interface ApprovalBridge {
  lifecycle?: ApprovalLifecycle;
  currentSession?(): boolean;
  refresh?(): void;
  timeoutMs?: number;
  publish(): void;
  dismiss(): void;
  receipt(source: PermissionSource, note?: string): void;
}

const expired = { ok: false, reasonCode: "expired" } as const;
const writeFailed = { ok: false, reasonCode: "writeFailed" } as const;

export function awaitApproval(
  pending: PendingPermissionRegistry,
  event: ChatPermissionEvent,
  ask: PermissionAsk,
  bridge: ApprovalBridge,
): Promise<Answer> {
  const owner = registration(pending);
  const { sessionId, messageId, requestId } = event;
  const { signal } = ask;
  const { lifecycle } = bridge;
  const closing = () => owner.closing || lifecycle?.closing() === true;
  if (closing()) {
    owner.stop?.(sessionId);
    return Promise.resolve("deny");
  }
  if (signal?.aborted || pending.has(requestId) || owner.waiting.has(requestId) || bridge.currentSession?.() === false)
    return Promise.resolve("deny");

  let resolve!: (answer: Answer) => void;
  const done = new Promise<Answer>((complete) => { resolve = complete; });
  let timer: ReturnType<typeof setTimeout> | undefined;
  let opening = true;
  let detached = false;
  let ended = false;
  let interrupted: Interruption | undefined;
  let lease: ApprovalLease | undefined;
  const entry: PendingPermission = {
    sessionId, event, workspaceRoot: ask.workspaceRoot, decide,
    finish(choice, note, source) {
      if (choice === "deny" && !note && !source) cancel();
      else void decide(choice, note, source);
    },
  };

  function current() {
    return !ended && !interrupted && !signal?.aborted && !closing() && pending.get(requestId) === entry &&
      bridge.currentSession?.() !== false;
  }

  function detach() {
    if (detached) return;
    detached = true;
    signal?.removeEventListener("abort", cancel);
    if (timer !== undefined) clearTimeout(timer);
    if (pending.get(requestId) !== entry) return;
    pending.delete(requestId);
    try { bridge.dismiss(); } catch { /* 窗口已销毁也必须继续结算。 */ }
    bridge.refresh?.();
  }

  function complete(choice: PermissionChoice, note?: string, source?: PermissionSource) {
    if (ended) return;
    ended = true;
    detach();
    owner.waiting.delete(requestId);
    if (source) bridge.receipt(source, note);
    resolve(choice === "deny" && note?.trim() ? { response: "deny", note } : choice);
  }

  async function settleInterruption(kind: Interruption) {
    try {
      await lease?.settle(kind);
    } catch {
      // 无法确认持久状态时也绝不放行，不把存储错误回传给模型或界面。
    }
    complete("deny");
  }

  function interrupt(kind: Interruption) {
    if (ended || interrupted) return;
    interrupted = closing() ? "shutdown" : kind;
    detach();
    // 若已有决定在等待落盘，交由它在最后一次存活校验后拒绝，不能二次消费同一记录。
    if (opening || entry.saving) return;
    if (lease) void settleInterruption(interrupted);
    else complete("deny");
  }

  function cancel() { interrupt("cancel"); }

  async function decide(
    choice: PermissionChoice, note?: string, source?: PermissionSource, save?: SavePermissionRule,
  ): Promise<PermissionResult> {
    if (!current()) { cancel(); return expired; }
    if (entry.saving) return { ok: false, reasonCode: "stale" };
    entry.saving = true;
    try {
      if (lease) {
        const held = lease;
        // 只有取得持久决定权后才能写项目规则。规则写入失败允许在同一张实时卡片重试，
        // 已封存的旧记录不会因此重新出现，也不会为本次重试再次登记。
        lease = undefined;
        let secured: boolean;
        try {
          secured = await held.settle(choice === "deny" ? "deny" : "allow");
        } catch {
          complete("deny");
          return writeFailed;
        }
        if (secured !== true) { complete("deny"); return expired; }
      }
      if (!current()) return expired;
      if (save) {
        const saved = await save(current);
        if (!current()) return expired;
        if (!saved.ok) return saved;
      }
      complete(choice, note, source);
      return { ok: true };
    } finally {
      entry.saving = false;
      if (!ended && !current()) complete("deny");
    }
  }

  async function register() {
    if (lifecycle) {
      try {
        // 用户停止或超时不能再发布等待记录，关机仍需持久封存未答请求。
        lease = await lifecycle.open(sessionId, messageId, ask,
          () => !ended && interrupted !== "cancel" && bridge.currentSession?.() !== false);
      } catch {
        complete("deny");
        return;
      }
    }
    opening = false;
    if (interrupted) {
      if (lease) await settleInterruption(interrupted);
      else complete("deny");
      return;
    }
    if (signal?.aborted || closing() || pending.has(requestId) || bridge.currentSession?.() === false) { cancel(); return; }
    pending.set(requestId, entry);
    try { bridge.publish(); } catch { /* 窗口重建后可从原表回放，推送失败不是用户拒绝。 */ }
    bridge.refresh?.();
  }

  owner.waiting.set(requestId, { sessionId, done, interrupt });
  if (bridge.timeoutMs !== undefined) timer = setTimeout(cancel, bridge.timeoutMs);
  signal?.addEventListener("abort", cancel, { once: true });
  void register();
  return done;
}

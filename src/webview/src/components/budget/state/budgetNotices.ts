import type { BudgetChange, BudgetSummary, BudgetTarget } from "../../../../../shared/budgetIpc";

export const keyOf = (target: BudgetTarget) => target.kind === "background" ? "background" : target.kind + ":" + target.id;

const priorities = ["limit", "unknown", "warning"] as const;
type Threshold = typeof priorities[number];
interface Message {
  change: BudgetChange;
  sequence: number;
  verifiedRevision?: number;
}
interface Notices {
  blocked?: Message;
  pending: Partial<Record<Threshold, Message>>;
  dismissed: Partial<Record<Threshold, string>>;
}

/** 同一周期、同一阈值只提醒一次。新缺口有独立的计数。 */
function condition(type: Threshold, budget: BudgetSummary) {
  const { since, policy, unknown } = budget;
  if (type === "warning" && budget.warned && policy.warnAt !== null) return since + ":" + policy.warnAt;
  if (type === "limit" && budget.blocked === "limit" && policy.stopAt !== null) return since + ":" + policy.stopAt;
  if (type === "unknown" && unknown > budget.acknowledged && (policy.warnAt !== null || policy.stopAt !== null))
    return since + ":" + unknown;
}

function otherScope({ target, source }: BudgetChange) {
  if (!source?.sessionId) return;
  const session = keyOf({ kind: "session", id: source.sessionId });
  const owner = source.kind === "background" ? "background" :
    source.kind === "automation" && source.id && typeof source.started === "boolean" ? keyOf(source) : undefined;
  if (keyOf(target) === session) return owner;
  if (keyOf(target) === owner) return session;
}

/** 同次运行以该账户自己的拦截为准。下一次作业可能已经换了目标或进入执行阶段。 */
function keepDirect(owner: string, previous: BudgetChange, incoming: BudgetChange) {
  if (keyOf(previous.target) !== owner) return false;
  if (incoming.target.kind !== "session") return true;
  const old = previous.source;
  const next = incoming.source;
  if (!old || !next || old.sessionId !== next.sessionId || old.kind !== next.kind) return false;
  return old.kind === "background" || next.kind === "automation" && old.started === next.started;
}

/** 各范围分别保存直接通知或已证实来源的转发。未打开的范围无需为通知查询金额。 */
export function createBudgetNotices(changed: (key: string) => void) {
  const rows = new Map<string, Notices>();
  let sequence = 0;

  function touch(key: string) {
    const row = rows.get(key) ?? { pending: {}, dismissed: {} };
    rows.delete(key);
    rows.set(key, row);
    while (rows.size > 128) {
      const first = rows.keys().next().value!;
      rows.delete(first);
      changed(first);
    }
    return row;
  }

  function current(key: string, budget?: BudgetSummary) {
    const row = rows.get(key);
    if (!row) return;
    if (row.blocked) return row.blocked.change;
    for (const type of priorities) {
      const message = row.pending[type];
      if (!message) continue;
      if (!budget) {
        if (!row.dismissed[type]) return message.change;
      } else if (message.verifiedRevision === budget.revision) {
        const id = condition(type, budget);
        if (id && row.dismissed[type] !== id) return message.change;
      }
    }
  }

  // 运行继续时清理自己的消息和受限账户的副本。仅核对到阈值禁用时，不能清掉其他账户的拦截。
  function clearBlocks(key: string, through = sequence, disabled = false) {
    for (const [scope, row] of rows) {
      if (!row.blocked || row.blocked.sequence > through) continue;
      const { target, reason } = row.blocked.change;
      if (keyOf(target) !== key && (disabled || scope !== key)) continue;
      if (disabled && reason !== "price" && reason !== "unknown" && reason !== "limit") continue;
      delete row.blocked;
      changed(scope);
    }
  }

  function receive(change: BudgetChange) {
    const key = keyOf(change.target);
    const message = { change: { ...change }, sequence: ++sequence };
    if (change.event !== "blocked") {
      clearBlocks(key);
      if (change.event === "changed") return;
      touch(key).pending[change.event] = message;
    } else {
      touch(key).blocked = message;
      const related = otherScope(change);
      if (related) {
        const row = touch(related);
        if (!row.blocked || !keepDirect(related, row.blocked.change, change)) {
          row.blocked = message;
          changed(related);
        }
      }
    }
    changed(key);
  }

  function confirm(budget: BudgetSummary, save?: { through: number; reset: boolean }) {
    const key = keyOf(budget.target);
    const row = rows.get(key);
    if (save) clearBlocks(key, save.through);
    else if (budget.policy.stopAt === null) clearBlocks(key, sequence, true);
    if (!row) return;
    for (const type of priorities) {
      const id = condition(type, budget);
      if (save?.reset || row.dismissed[type] !== id) delete row.dismissed[type];
      const message = row.pending[type];
      if (!message) continue;
      if (message.sequence <= (save?.through ?? sequence) && (save?.reset || !id || row.dismissed[type] === id)) {
        delete row.pending[type];
      } else if (id) message.verifiedRevision = budget.revision;
    }
    changed(key);
  }

  function dismiss(key: string, notice: BudgetChange, budget?: BudgetSummary) {
    const row = rows.get(key);
    if (!row || current(key, budget) !== notice) return;
    if (notice.event === "blocked") {
      delete row.blocked;
    } else if (budget) {
      for (const type of priorities) {
        const id = condition(type, budget);
        if (id && row.pending[type]) {
          row.dismissed[type] = id;
          delete row.pending[type];
        }
      }
    }
    changed(key);
  }

  // 补全当前模型单价后，同一次拦截的各范围副本一并撤下，其他限额和缺口保持。
  function clearPrices() {
    for (const [key, row] of rows) {
      if (row.blocked?.change.reason !== "price") continue;
      delete row.blocked;
      changed(key);
    }
  }

  function remove(key: string) {
    clearBlocks(key);
    if (rows.delete(key)) changed(key);
  }

  return { current, receive, confirm, dismiss, remove, clearPrices, sequence: () => sequence, clear: () => rows.clear() };
}

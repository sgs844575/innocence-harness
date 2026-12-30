import type { BudgetChange, BudgetResult, BudgetTarget } from "../../../../../shared/budgetIpc";
import type { BudgetBinding, BudgetClient } from "../contracts";
import { createBudgetNotices, keyOf } from "./budgetNotices";

const disabled = { ok: false, reason: "disabled" } as const;
const stale = { ok: false, reason: "stale" } as const;
const failed = { ok: false, reason: "storage" } as const;
export const unavailable: BudgetBinding = {
  phase: "unavailable", saving: false, refresh() {}, dismiss() {}, update: async () => disabled,
};
const loading: BudgetBinding = { ...unavailable, phase: "loading" };

type Listener = () => void;
interface Entry {
  target: BudgetTarget;
  binding: BudgetBinding;
  listeners: Set<Listener>;
  read: number;
  revision: number;
  stale: boolean;
}

function checked(result: BudgetResult, target: BudgetTarget): BudgetResult {
  if (result?.ok === false) return result;
  if (result?.ok !== true) return failed;
  const b = result.budget;
  if (!b?.target || keyOf(b.target) !== keyOf(target) || !b.policy || typeof b.warned !== "boolean" ||
      typeof b.amount !== "string" || !/^\d+(?:\.\d+)?$/.test(b.amount) ||
      ![b.policy.warnAt, b.policy.stopAt].every(n => n === null || Number.isFinite(n) && n >= 0) ||
      ![b.revision, b.since, b.priced, b.unknown, b.acknowledged, b.pending].every(n => Number.isSafeInteger(n) && n >= 0))
    return failed;
  return result;
}

export function createBudgetState(client: BudgetClient) {
  const entries = new Map<string, Entry>();
  const watchers = new Map<string, Set<Listener>>();
  const notices = createBudgetNotices(notify);
  let connection: symbol | undefined;
  let owners = 0;
  let stop: (() => void) | undefined;

  const live = (entry: Entry) => connection && entries.get(keyOf(entry.target)) === entry;

  function publish(entry: Entry, change?: Partial<BudgetBinding>) {
    const key = keyOf(entry.target);
    const next = { ...entry.binding, ...change };
    const message = notices.current(key, next.budget);
    const notice = next.budget || message?.event === "blocked" ? message : undefined;
    if (notice !== next.notice) {
      next.notice = notice;
      // 操作回执返回前可能又发生了一次拦截。旧按钮只能关闭当时看到的通知。
      next.dismiss = () => {
        if (notice && live(entry) && entry.binding.notice === notice)
          notices.dismiss(key, notice, entry.binding.budget);
      };
    } else if (!change) return;
    entry.binding = next;
    for (const listener of entry.listeners) listener();
  }

  function notify(key: string) {
    const entry = entries.get(key);
    if (entry) publish(entry);
    for (const watcher of watchers.get(key) ?? []) watcher();
  }

  function changed(change: BudgetChange) {
    notices.receive(change);
    const entry = entries.get(keyOf(change.target));
    if (entry?.listeners.size) void load(entry);
  }

  async function load(entry: Entry) {
    if (!live(entry) || !entry.listeners.size) return;
    const read = ++entry.read;
    const revision = entry.revision;
    if (!stop) {
      publish(entry, { phase: "failed", budget: undefined, reason: "storage" });
      return;
    }
    publish(entry, { phase: "loading", reason: undefined });
    let result: BudgetResult;
    try { result = checked(await client.getBudget(entry.target), entry.target); } catch { result = failed; }
    if (!live(entry) || read !== entry.read) return;
    // 保存后到达的在途旧回执不得覆盖新版本，包括较早请求抛出的错误。
    if (revision < entry.revision && (!result.ok || result.budget.revision <= entry.revision)) return;
    if (result.ok && result.budget.revision < entry.revision) result = stale;
    if (result.ok) {
      entry.stale = false;
      entry.revision = result.budget.revision;
      notices.confirm(result.budget);
      publish(entry, { phase: "ready", budget: result.budget, reason: undefined });
    } else {
      if (result.reason === "missing") notices.remove(keyOf(entry.target));
      publish(entry, { phase: "failed", budget: undefined, reason: result.reason });
    }
  }

  async function update(entry: Entry, input: Parameters<BudgetBinding["update"]>[0]): Promise<BudgetResult> {
    if (!live(entry) || !entry.listeners.size) return disabled;
    if (entry.binding.saving) return { ok: false, reason: "busy" };
    if (entry.stale || entry.binding.phase !== "ready" || entry.revision !== input.expectedRevision) return stale;
    const { expectedRevision, expectedAutomation, action, policy: { warnAt, stopAt } } = input;
    const through = notices.sequence();
    entry.read++;
    publish(entry, { saving: true });
    let result: BudgetResult;
    try {
      result = checked(await client.updateBudget({
        target: entry.target, expectedRevision, policy: { warnAt, stopAt }, ...(action && { action }),
        ...(expectedAutomation && { expectedAutomation }),
      }), entry.target);
    } catch { result = failed; }
    if (!live(entry)) return disabled;
    if (result.ok && result.budget.revision < entry.revision) result = stale;
    if (result.ok) {
      entry.revision = result.budget.revision;
      notices.confirm(result.budget, { through, reset: action === "reset" });
      publish(entry, { phase: "ready", budget: result.budget, saving: false, reason: undefined });
    } else {
      entry.stale = result.reason === "stale" && expectedRevision === entry.revision;
      publish(entry, { saving: false });
    }
    if (!entry.listeners.size) entries.delete(keyOf(entry.target));
    return result;
  }

  function scope(target: BudgetTarget) {
    const key = keyOf(target);
    return {
      snapshot: () => entries.get(key)?.binding ?? loading,
      notice: () => notices.current(key),
      watch(listener: Listener) {
        const group = watchers.get(key) ?? new Set<Listener>();
        watchers.set(key, group);
        group.add(listener);
        return () => {
          group.delete(listener);
          if (!group.size && watchers.get(key) === group) watchers.delete(key);
        };
      },
      subscribe(listener: Listener) {
        let entry = entries.get(key);
        if (!entry) {
          const item: Entry = {
            target, read: 0, revision: -1, stale: false, listeners: new Set(),
            binding: {
              ...loading,
              update: input => update(item, input),
              refresh: () => {
                if (live(item) && !stop) listen();
                void load(item);
              },
            },
          };
          entries.set(key, entry = item);
        }
        const first = !entry.listeners.size;
        entry.listeners.add(listener);
        if (first) void load(entry);
        return () => {
          entry.listeners.delete(listener);
          if (entry.listeners.size || entries.get(key) !== entry) return;
          if (entry.binding.saving) {
            // 只保留在途写锁。重新打开先核对，不沿用上次的金额和旧请求。
            entry.read++;
            entry.binding = { ...entry.binding, phase: "loading", budget: undefined, notice: undefined };
          } else entries.delete(key);
        };
      },
    };
  }

  function listen() {
    const token = connection = Symbol();
    try {
      stop = client.onBudgetChanged(change => { if (token === connection) changed(change); });
    } catch {
      // 监听注册失败时不可把一次读数当作可持续核对的版本。
      connection = Symbol();
      stop = undefined;
    }
  }

  function connect() {
    if (++owners === 1) {
      listen();
      for (const entry of entries.values()) void load(entry);
    }
    let released = false;
    return () => {
      if (released) return;
      released = true;
      if (--owners > 0) return;
      connection = undefined;
      entries.clear();
      notices.clear();
      watchers.clear();
      try { stop?.(); } catch { /* 失效的订阅已不能再提交事件。 */ }
      stop = undefined;
    };
  }

  return { connect, scope, clearPrices: notices.clearPrices };
}

export type BudgetState = ReturnType<typeof createBudgetState>;

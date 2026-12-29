import { randomUUID } from "node:crypto";
import type { ModelCallReceipt, UsageMetadata } from "@innocenceharness/harness-providers";
import { admission, charge, indexAccounts, revise, update, view } from "./accounts";
import { Admissions, cancelled, type Admission } from "./admission";
import { assertBudgetLedger, assertScope, assertUpdate, isCount, priceSnapshot, scopeKey, uniqueScopes } from "./ledger";
import {
  BudgetError, type BudgetEvent, type BudgetLedger, type BudgetPending, type BudgetPrice,
  type BudgetScope, type BudgetService, type BudgetServiceOptions,
} from "./types";

function guarded<T>(operation: () => T): T {
  try { return operation(); }
  catch { throw new BudgetError("storage"); }
}

function sameRequest(a: BudgetPending, b: BudgetPending): boolean {
  return a.startedAt === b.startedAt && a.id === b.id
    && a.scopes.length === b.scopes.length && a.scopes.every((s, i) => scopeKey(s) === scopeKey(b.scopes[i]))
    && a.price.providerId === b.price.providerId && a.price.modelId === b.price.modelId
    && a.price.priceInput === b.price.priceInput && a.price.priceCachedInput === b.price.priceCachedInput
    && a.price.priceOutput === b.price.priceOutput;
}

function reserveFinalization(next: BudgetLedger) {
  if (!isCount(next.revision + next.pending.length)) throw new BudgetError("storage");
  const counts = new Map<string, number>();
  for (const record of next.pending) {
    for (const scope of record.scopes) {
      const key = scopeKey(scope);
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
  }
  for (const account of next.accounts) {
    const count = counts.get(scopeKey(account.scope)) ?? 0;
    if (!isCount(account.priced + count) || !isCount(account.unknown + count)) throw new BudgetError("storage");
  }
}

export function createBudgetService(options: BudgetServiceOptions): BudgetService {
  const queue = new Admissions();
  const owned = new Map<string, BudgetPending>();
  const undelivered = new Set<string>();
  const uncertain = new Set<string>();
  let closed = false;

  function now(): number {
    const time = guarded(options.now ?? Date.now);
    if (!isCount(time)) throw new BudgetError("storage");
    return time;
  }

  function read(): BudgetLedger {
    return guarded(() => {
      const previous = options.storage.read();
      assertBudgetLedger(previous);
      const pending = new Map(previous.pending.map(p => [p.id, p]));
      for (const entry of owned.values()) {
        const saved = pending.get(entry.id);
        if (!saved || !sameRequest(entry, saved)) throw new BudgetError("storage");
      }
      return previous;
    });
  }

  function checkOpen(scopes: BudgetScope[] = []) {
    if (closed) throw new BudgetError("disabled");
    if (scopes.some(s => uncertain.has(scopeKey(s)))) throw new BudgetError("storage");
  }

  // 读端口返回的快照原样用作比较凭证，修改、修订、容量预留均在独立副本上完成。
  function commit(previous: BudgetLedger, next: BudgetLedger, scopes: BudgetScope[]) {
    const affected = new Set(scopes.map(scopeKey));
    const before = indexAccounts(previous);
    const notifications: [BudgetScope, BudgetEvent][] = [];
    next.revision++;
    for (const account of next.accounts) {
      const key = scopeKey(account.scope);
      if (!affected.has(key)) continue;
      for (const event of revise(before.get(key), account)) notifications.push([account.scope, event]);
    }
    guarded(() => {
      assertBudgetLedger(next);
      reserveFinalization(next);
      options.storage.write(previous, next);
    });
    for (const [scope, event] of notifications) {
      try { options.changed?.({ ...scope }, event); }
      catch { /* 通知失败不影响已提交的请求。 */ }
    }
  }

  function finalize(previous: BudgetLedger, pending: BudgetPending[], cancel = false, usage?: UsageMetadata) {
    if (pending.length === 0) return;
    const ids = new Set(pending.map(p => p.id));
    const next = structuredClone(previous);
    next.pending = next.pending.filter(p => !ids.has(p.id));
    const accounts = indexAccounts(next);
    for (const request of pending) {
      if (!cancel && !undelivered.has(request.id)) charge(accounts, request, usage);
      owned.delete(request.id);
      undelivered.delete(request.id);
    }
    commit(previous, next, pending.flatMap(p => p.scopes));
  }

  function makeReceipt(record: BudgetPending): ModelCallReceipt {
    async function settle(cancel: boolean, usage?: UsageMetadata): Promise<void> {
      if (closed || !owned.has(record.id)) return;
      try {
        finalize(read(), [record], cancel, usage);
      } catch {
        // 无法确认是否成功写入时，只能由独占重启核对，不能拿旧余额继续扣费。
        for (const scope of record.scopes) uncertain.add(scopeKey(scope));
        throw new BudgetError("storage");
      } finally {
        owned.delete(record.id);
        undelivered.delete(record.id);
        queue.recheck(record.scopes);
      }
    }
    return { finish: usage => settle(false, usage), cancel: () => settle(true) };
  }

  function begin(scopes: BudgetScope[], price: BudgetPrice): Admission {
    checkOpen(scopes);
    const previous = read();
    const { enabled, wait } = admission(previous, scopes, price, owned);
    if (wait) return "wait";
    if (!enabled.length) return;
    const record = { id: randomUUID(), scopes: enabled, price, startedAt: now() };
    const next = structuredClone(previous);
    next.pending.push(structuredClone(record));
    owned.set(record.id, record);
    undelivered.add(record.id);
    try {
      commit(previous, next, enabled);
      return record;
    } catch (error) {
      owned.delete(record.id);
      undelivered.delete(record.id);
      throw error;
    }
  }

  return {
    view(scope) {
      assertScope(scope);
      checkOpen([scope]);
      return view(read(), scope);
    },
    update(scope, input) {
      assertScope(scope);
      assertUpdate(input);
      checkOpen([scope]);
      const previous = read();
      const next = structuredClone(previous);
      if (update(next, scope, input, now)) {
        commit(previous, next, [scope]);
        queue.recheck([scope]);
      }
      return view(next, scope);
    },
    check(scopes, price) {
      const targets = uniqueScopes(scopes);
      checkOpen(targets);
      admission(read(), targets, priceSnapshot(price), owned);
    },
    gate(scopes, price) {
      const targets = uniqueScopes(scopes);
      const rates = priceSnapshot(price);
      return {
        async begin(signal) {
          const record = await queue.begin(targets, () => begin(targets, rates), signal);
          // 同步落盘到异步交付之间仍可被关闭或撤销，未交付就不会有底层请求。
          checkOpen();
          const receipt = record && makeReceipt(record);
          if (signal?.aborted) {
            await receipt?.cancel();
            throw cancelled();
          }
          if (record) undelivered.delete(record.id);
          return receipt;
        },
      };
    },
    recover() {
      checkOpen();
      if (owned.size || queue.busy) throw new BudgetError("busy");
      const previous = read();
      finalize(previous, previous.pending);
    },
    busy: () => owned.size > 0 || queue.busy,
    async dispose() {
      if (closed) return;
      closed = true;
      queue.recheck();
      if (!owned.size) return;
      try { finalize(read(), [...owned.values()]); }
      finally {
        owned.clear();
        undelivered.clear();
      }
    },
  };
}

import { isDeepStrictEqual } from "node:util";
import {
  assertBudgetLedger, BudgetError, CLOSED_LIMIT, compareBudgetAmounts, MAX_BUDGET_AMOUNT_LENGTH, scopeKey,
  type BudgetAccount, type BudgetLedger,
} from "@innocenceharness/harness-budget";
import { MAX_DOCUMENT_BYTES } from "./localDocumentFile";

export function checkBudgetStorage(condition: unknown): asserts condition {
  if (!condition) throw new BudgetError("storage");
}

export function decodeBudgetLedger(text: string): BudgetLedger {
  try {
    const value: unknown = JSON.parse(text);
    assertBudgetLedger(value);
    // 兼容早期缩进文档和末尾换行，同时拒绝重复键及无法无损重写的数值。
    const raw = text.trim();
    checkBudgetStorage(JSON.stringify(value) === raw || JSON.stringify(value, null, 2) === raw.replace(/\r\n/g, "\n"));
    return value;
  } catch {
    throw new BudgetError("storage");
  }
}

function increase(value: number, count: number) {
  const end = value + count;
  checkBudgetStorage(Number.isSafeInteger(end));
  return String(end).length - String(value).length;
}

/** 为每一笔单独结算保留修订号与计数进位空间。每个被引用的账户只需预留一次最宽金额。 */
export function encodeBudgetLedger(ledger: BudgetLedger): string {
  assertBudgetLedger(ledger);
  const text = JSON.stringify(ledger);
  const pending = new Map<string, number>();
  for (const record of ledger.pending) {
    for (const scope of record.scopes) {
      const key = scopeKey(scope);
      pending.set(key, (pending.get(key) ?? 0) + 1);
    }
  }
  let required = Buffer.byteLength(text) + increase(ledger.revision, ledger.pending.length);
  for (const account of ledger.accounts) {
    const count = pending.get(scopeKey(account.scope));
    if (!count) continue;
    required += MAX_BUDGET_AMOUNT_LENGTH - account.amount.length + increase(account.revision, count)
      + increase(account.priced, count) + increase(account.unknown, count) + (account.warned ? 1 : 0);
  }
  checkBudgetStorage(required <= MAX_DOCUMENT_BYTES);
  return text;
}

function archived(ledger: BudgetLedger) {
  const result = new Map<string, BudgetAccount[]>();
  for (const account of ledger.closed) {
    const key = scopeKey(account.scope);
    const history = result.get(key) ?? [];
    history.push(account);
    result.set(key, history);
  }
  return result;
}

/** 计费价格只在登记时取样，同一请求不可中途改价、改归属或复用其他请求的修订。 */
function changedScopes(previous: BudgetLedger, current: BudgetLedger) {
  const prior = new Map(previous.pending.map((item) => [item.id, item]));
  const changed = new Set<string>();
  for (const item of current.pending) {
    const old = prior.get(item.id);
    if (old) {
      checkBudgetStorage(isDeepStrictEqual(item, old));
      prior.delete(item.id);
    } else for (const scope of item.scopes) changed.add(scopeKey(scope));
  }
  for (const item of prior.values()) for (const scope of item.scopes) changed.add(scopeKey(scope));
  return changed;
}

/** 同范围的进度不能倒退。新周期可能与旧周期同毫秒，按修订和已保留的结转证据识别。 */
export function assertBudgetAdvance(previous: BudgetLedger, current: BudgetLedger) {
  const delta = current.revision - previous.revision;
  checkBudgetStorage(delta >= 0);
  if (!delta) {
    checkBudgetStorage(isDeepStrictEqual(previous, current));
    return;
  }
  const accounts = new Map(current.accounts.map((item) => [scopeKey(item.scope), item]));
  const closed = archived(current);
  const changed = changedScopes(previous, current);
  for (const old of previous.closed) {
    const history = closed.get(scopeKey(old.scope)) ?? [];
    if (history.length === CLOSED_LIMIT && history[0]!.revision > old.revision) continue;
    checkBudgetStorage(history.some((cycle) => isDeepStrictEqual(old, cycle)));
  }
  for (const old of previous.accounts) {
    const key = scopeKey(old.scope);
    const next = accounts.get(key);
    checkBudgetStorage(next && next.revision >= old.revision && next.revision - old.revision <= delta);
    if (changed.has(key)) checkBudgetStorage(next.revision > old.revision);
    const history = closed.get(key) ?? [];
    // 长期未切回时，原周期可能已被十二次以上的结转自然裁剪。
    if (history.length === CLOSED_LIMIT && history[0]!.revision > old.revision &&
        next.revision - old.revision > CLOSED_LIMIT) continue;
    const sameCycle = history.find((item) => item.revision >= old.revision) ?? next;
    if (sameCycle.revision === old.revision) {
      checkBudgetStorage(isDeepStrictEqual(sameCycle, old));
    } else {
      checkBudgetStorage(sameCycle.since === old.since && sameCycle.priced >= old.priced &&
        sameCycle.unknown >= old.unknown && sameCycle.acknowledged >= old.acknowledged &&
        compareBudgetAmounts(sameCycle.amount, old.amount) >= 0);
    }
  }
}

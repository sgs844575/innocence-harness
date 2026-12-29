import type { UsageMetadata } from "@innocenceharness/harness-providers";
import { CLOSED_LIMIT, scopeKey } from "./ledger";
import { addAmount, free, incomplete, priceUsage, reached } from "./pricing";
import {
  BudgetError, type BudgetAccount, type BudgetEvent, type BudgetLedger, type BudgetPending,
  type BudgetPrice, type BudgetScope, type BudgetUpdate, type BudgetView,
} from "./types";

export function indexAccounts(ledger: BudgetLedger): Map<string, BudgetAccount> {
  return new Map(ledger.accounts.map(a => [scopeKey(a.scope), a]));
}

function accountByKey(ledger: BudgetLedger, key: string) {
  return ledger.accounts.find(a => scopeKey(a.scope) === key);
}

function contains(record: BudgetPending, key: string) {
  return record.scopes.some(s => scopeKey(s) === key);
}

function empty(scope: BudgetScope): BudgetAccount {
  return {
    scope: { ...scope }, policy: { warnAt: null, stopAt: null }, since: 0, revision: 0,
    amount: "0", priced: 0, unknown: 0, acknowledged: 0, warned: false,
  };
}

function blocked(a: BudgetAccount): BudgetView["blocked"] {
  if (a.policy.stopAt === null) return;
  if (reached(a.amount, a.policy.stopAt)) return "limit";
  if (a.unknown > a.acknowledged) return "unknown";
}

export function view(ledger: BudgetLedger, scope: BudgetScope): BudgetView {
  const key = scopeKey(scope);
  const account = accountByKey(ledger, key) ?? empty(scope);
  const reason = blocked(account);
  return {
    ...structuredClone(account),
    pending: ledger.pending.filter(p => contains(p, key)).length,
    ...(reason && { blocked: reason }),
  };
}

export function update(ledger: BudgetLedger, scope: BudgetScope, input: BudgetUpdate, now: () => number): boolean {
  const key = scopeKey(scope);
  const current = accountByKey(ledger, key);
  if (input.expectedRevision !== (current?.revision ?? 0)) throw new BudgetError("stale");
  if (input.action && ledger.pending.some(p => contains(p, key))) throw new BudgetError("busy");
  const account = current ?? empty(scope);
  const { policy, action } = input;
  if (policy.warnAt === account.policy.warnAt && policy.stopAt === account.policy.stopAt
      && (action !== "reset" || !current)
      && (action !== "acknowledge" || account.acknowledged === account.unknown)) return false;

  if (!current) {
    account.since = now();
    ledger.accounts.push(account);
  } else if (action === "reset") {
    ledger.closed.push(structuredClone(current));
    const cycles = ledger.closed.filter(c => scopeKey(c.scope) === key);
    if (cycles.length > CLOSED_LIMIT) ledger.closed.splice(ledger.closed.indexOf(cycles[0]), 1);
    Object.assign(account, empty(scope), { since: now(), revision: current.revision });
  }
  if (action === "acknowledge") account.acknowledged = account.unknown;
  account.policy = { ...policy };
  return true;
}

// 仅对同一硬限制内的可能付费请求排队。其他范围不能被排队者预占。
export function admission(
  ledger: BudgetLedger, scopes: BudgetScope[], price: BudgetPrice, owned: ReadonlyMap<string, BudgetPending>,
): { enabled: BudgetScope[]; wait: boolean } {
  const enabled: BudgetScope[] = [];
  let wait = false;
  for (const scope of scopes) {
    const key = scopeKey(scope);
    const a = accountByKey(ledger, key);
    if (!a || (a.policy.warnAt === null && a.policy.stopAt === null)) continue;
    enabled.push(scope);
    if (a.policy.stopAt === null || free(price)) continue;
    const reason = blocked(a);
    if (reason) throw new BudgetError(reason);
    if (incomplete(price)) throw new BudgetError("price");
    for (const pending of ledger.pending) {
      if (!contains(pending, key) || free(pending.price)) continue;
      if (!owned.has(pending.id)) throw new BudgetError("busy");
      wait = true;
    }
  }
  return { enabled, wait };
}

export function charge(accounts: ReadonlyMap<string, BudgetAccount>, pending: BudgetPending, usage?: UsageMetadata) {
  const amount = priceUsage(pending.price, usage);
  for (const scope of pending.scopes) {
    const account = accounts.get(scopeKey(scope));
    if (!account) throw new BudgetError("storage");
    if (amount === undefined) account.unknown++;
    else {
      account.amount = addAmount(account.amount, amount);
      account.priced++;
    }
  }
}

export function revise(old: BudgetAccount | undefined, account: BudgetAccount): BudgetEvent[] {
  account.revision++;
  account.warned = reached(account.amount, account.policy.warnAt);
  const events: BudgetEvent[] = [];
  if (account.warned && (!old?.warned || old.policy.warnAt !== account.policy.warnAt)) events.push("warning");
  if (blocked(account) === "limit" && (!old || blocked(old) !== "limit" || old.policy.stopAt !== account.policy.stopAt))
    events.push("limit");
  if (account.unknown > (old?.unknown ?? 0)) events.push("unknown");
  if (!events.length) events.push("changed");
  return events;
}

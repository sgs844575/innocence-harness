import { BudgetError, type BudgetAccount, type BudgetLedger, type BudgetPolicy, type BudgetPrice, type BudgetScope, type BudgetUpdate } from "./types";

// 最大有限单价 × 两种安全整数用量 × 安全整数笔数 / 百万；最小正单价 / 百万。
export const MAX_BUDGET_AMOUNT_LENGTH = 335 + 1 + 330;
export const MAX_BUDGET_SCOPE_ID_LENGTH = 64 * 1024 * 1024;
export const CLOSED_LIMIT = 12;
const amountPattern = /^(?:0|[1-9][0-9]{0,334})(?:\.[0-9]{0,329}[1-9])?$/;

export function emptyBudgetLedger(): BudgetLedger {
  return { version: 1, revision: 0, accounts: [], pending: [], closed: [] };
}

function valid(condition: unknown): asserts condition {
  if (!condition) throw new BudgetError("invalid");
}

function fields(value: unknown, required: string[], optional: string[] = []): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value)
    && required.every(key => Object.hasOwn(value, key))
    && Object.keys(value).every(key => required.includes(key) || optional.includes(key));
}

export function isCount(n: unknown): n is number {
  return typeof n === "number" && Number.isSafeInteger(n) && n >= 0;
}

function nonnegative(n: unknown): n is number {
  return typeof n === "number" && Number.isFinite(n) && n >= 0;
}

function identifier(s: unknown): s is string {
  return typeof s === "string" && s.length > 0 && s.length <= MAX_BUDGET_SCOPE_ID_LENGTH && s === s.trim();
}

export function scopeKey(scope: BudgetScope): string {
  return JSON.stringify([scope.kind, scope.id, scope.createdAt]);
}

export function assertScope(scope: unknown): asserts scope is BudgetScope {
  valid(fields(scope, ["kind", "id", "createdAt"]) && identifier(scope.id) && isCount(scope.createdAt));
  valid(scope.kind === "session" || scope.kind === "automation"
    || (scope.kind === "background" && scope.id === "all" && scope.createdAt === 0));
}

export function uniqueScopes(scopes: unknown): BudgetScope[] {
  valid(Array.isArray(scopes));
  const result = new Map<string, BudgetScope>();
  for (const entry of scopes) {
    assertScope(entry);
    result.set(scopeKey(entry), { kind: entry.kind, id: entry.id, createdAt: entry.createdAt });
  }
  return [...result.values()];
}

function assertPolicy(p: unknown): asserts p is BudgetPolicy {
  valid(fields(p, ["warnAt", "stopAt"]));
  valid(p.warnAt === null || (nonnegative(p.warnAt) && p.warnAt > 0));
  valid(p.stopAt === null || (nonnegative(p.stopAt) && (p.warnAt === null || p.warnAt < p.stopAt)));
}

export function assertUpdate(input: unknown): asserts input is BudgetUpdate {
  valid(fields(input, ["expectedRevision", "policy"], ["action"]) && isCount(input.expectedRevision));
  assertPolicy(input.policy);
  valid(input.action === undefined || (Object.hasOwn(input, "action") &&
    (input.action === "acknowledge" || input.action === "reset")));
}

const prices = ["priceInput", "priceCachedInput", "priceOutput"] as const;

function modelIdentity(value: unknown): value is string {
  // 旧配置以完整字符串匹配服务和模型。只验证非空，不改变有效的身份或与同名项合并。
  return typeof value === "string" && value.length <= MAX_BUDGET_SCOPE_ID_LENGTH && value.trim().length > 0;
}

export function priceSnapshot(input: unknown): BudgetPrice {
  valid(fields(input, ["providerId", "modelId"], [...prices]) && modelIdentity(input.providerId) && modelIdentity(input.modelId));
  const result: BudgetPrice = { providerId: input.providerId, modelId: input.modelId };
  for (const key of prices) {
    if (!Object.hasOwn(input, key)) continue;
    const price = input[key];
    if (price === undefined) continue;
    valid(nonnegative(price));
    result[key] = price;
  }
  return result;
}

function assertAccount(a: unknown, revision: number): asserts a is BudgetAccount {
  valid(fields(a, ["scope", "policy", "revision", "since", "amount", "priced", "unknown", "acknowledged", "warned"]));
  assertScope(a.scope);
  assertPolicy(a.policy);
  valid(isCount(a.revision) && a.revision > 0 && a.revision <= revision && isCount(a.since));
  valid(typeof a.amount === "string" && a.amount.length <= MAX_BUDGET_AMOUNT_LENGTH && amountPattern.test(a.amount));
  valid(isCount(a.priced) && isCount(a.unknown) && isCount(a.acknowledged)
    && a.acknowledged <= a.unknown && typeof a.warned === "boolean");
}

export function assertBudgetLedger(value: unknown): asserts value is BudgetLedger {
  valid(fields(value, ["version", "revision", "accounts", "pending", "closed"]));
  valid(value.version === 1 && isCount(value.revision) && Array.isArray(value.accounts)
    && Array.isArray(value.pending) && Array.isArray(value.closed));
  valid((value.revision === 0) === (value.accounts.length === 0));
  const accounts = new Map<string, BudgetAccount>();
  for (const account of value.accounts) {
    assertAccount(account, value.revision);
    const key = scopeKey(account.scope);
    valid(!accounts.has(key));
    accounts.set(key, account);
  }
  const history = new Map<string, { count: number; revision: number }>();
  for (const cycle of value.closed) {
    assertAccount(cycle, value.revision);
    const key = scopeKey(cycle.scope);
    const current = accounts.get(key);
    const previous = history.get(key);
    valid(current && cycle.revision < current.revision && cycle.revision > (previous?.revision ?? 0));
    const count = (previous?.count ?? 0) + 1;
    valid(count <= CLOSED_LIMIT);
    history.set(key, { count, revision: cycle.revision });
  }
  const ids = new Set<string>();
  for (const record of value.pending) {
    valid(fields(record, ["id", "scopes", "price", "startedAt"]) && identifier(record.id) && isCount(record.startedAt));
    valid(!ids.has(record.id) && Array.isArray(record.scopes) && record.scopes.length > 0);
    ids.add(record.id);
    const scopes = uniqueScopes(record.scopes);
    valid(scopes.length === record.scopes.length && scopes.every(scope => accounts.has(scopeKey(scope))));
    priceSnapshot(record.price);
  }
}

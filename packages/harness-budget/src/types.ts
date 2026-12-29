import type { ModelCallGate } from "@innocenceharness/harness-providers";

export interface BudgetScope {
  kind: "session" | "automation" | "background";
  id: string;
  createdAt: number;
}

export interface BudgetPolicy {
  warnAt: number | null;
  stopAt: number | null;
}

export interface BudgetPrice {
  providerId: string;
  modelId: string;
  priceInput?: number;
  priceCachedInput?: number;
  priceOutput?: number;
}

export interface BudgetAccount {
  scope: BudgetScope;
  policy: BudgetPolicy;
  revision: number;
  since: number;
  amount: string;
  priced: number;
  unknown: number;
  acknowledged: number;
  warned: boolean;
}

export interface BudgetView extends BudgetAccount {
  pending: number;
  blocked?: "limit" | "unknown";
}

export interface BudgetPending {
  id: string;
  scopes: BudgetScope[];
  price: BudgetPrice;
  startedAt: number;
}

export interface BudgetLedger {
  version: 1;
  revision: number;
  accounts: BudgetAccount[];
  pending: BudgetPending[];
  closed: BudgetAccount[];
}

export interface BudgetStorage {
  read(): BudgetLedger;
  write(previous: BudgetLedger, next: BudgetLedger): void;
}

export type BudgetIssue = "limit" | "unknown" | "price" | "storage" | "stale" | "invalid" | "busy" | "disabled";

export class BudgetError extends Error {
  constructor(readonly reason: BudgetIssue) {
    super("Budget " + reason);
    this.name = "BudgetError";
  }
}

export interface BudgetUpdate {
  expectedRevision: number;
  policy: BudgetPolicy;
  action?: "acknowledge" | "reset";
}

export type BudgetEvent = "changed" | "warning" | "limit" | "unknown";

export interface BudgetServiceOptions {
  storage: BudgetStorage;
  changed?(scope: BudgetScope, event: BudgetEvent): void;
  now?(): number;
}

export interface BudgetService {
  view(scope: BudgetScope): BudgetView;
  update(scope: BudgetScope, input: BudgetUpdate): BudgetView;
  check(scopes: BudgetScope[], price: BudgetPrice): void;
  gate(scopes: BudgetScope[], price: BudgetPrice): ModelCallGate;
  recover(): void;
  busy(): boolean;
  dispose(): Promise<void>;
}

/** 窗口只提交已有对象的引用。创建时间、已用金额、请求归属与单价均由主机取得。 */
export type BudgetTarget =
  | { kind: "session"; id: string }
  | { kind: "automation"; id: string }
  | { kind: "background" };

export interface BudgetPolicy {
  warnAt: number | null;
  stopAt: number | null;
}

export interface BudgetUpdateRequest {
  target: BudgetTarget;
  expectedRevision: number;
  policy: BudgetPolicy;
  action?: "acknowledge" | "reset";
}

export interface BudgetSummary {
  target: BudgetTarget;
  policy: BudgetPolicy;
  revision: number;
  since: number;
  amount: string;
  priced: number;
  unknown: number;
  acknowledged: number;
  pending: number;
  warned: boolean;
  blocked?: "limit" | "unknown";
}

export type BudgetFailure = "limit" | "unknown" | "price" | "storage" | "stale" | "invalid" | "busy" | "disabled" | "missing";
export type BudgetResult = { ok: true; budget: BudgetSummary } | { ok: false; reason: BudgetFailure };
export interface BudgetChange {
  target: BudgetTarget;
  event: "changed" | "warning" | "limit" | "unknown" | "blocked";
  reason?: BudgetFailure;
}

export const budgetChannels = {
  getBudget: "budget:get",
  updateBudget: "budget:update",
  budgetChanged: "budget:changed",
} as const;

export interface BudgetApi {
  getBudget(target: BudgetTarget): Promise<BudgetResult>;
  updateBudget(request: BudgetUpdateRequest): Promise<BudgetResult>;
  onBudgetChanged(listener: (event: BudgetChange) => void): () => void;
}

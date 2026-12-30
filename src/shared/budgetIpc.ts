/** 窗口只提交已有对象的引用。创建时间、已用金额、请求归属与单价均由主机取得。 */
export type BudgetTarget =
  | { kind: "session"; id: string }
  | { kind: "automation"; id: string }
  | { kind: "background" };

export interface BudgetPolicy {
  warnAt: number | null;
  stopAt: number | null;
}

/** 从自动化进入的预算写入额外核对来源。各字段只作比较，不决定实际记账对象。 */
export interface BudgetAutomationCheck {
  id: string;
  createdAt: number;
  updatedAt: number;
  targetSessionId?: string;
  session?: { id: string; createdAt: number };
}

export interface BudgetUpdateRequest {
  expectedAutomation?: BudgetAutomationCheck;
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

export type BudgetFailure = "limit" | "unknown" | "price" | "storage" | "stale" | "invalid" | "busy" | "disabled" | "missing" | "association";
export type BudgetResult = { ok: true; budget: BudgetSummary } | { ok: false; reason: BudgetFailure };
export interface BudgetChange {
  target: BudgetTarget;
  event: "changed" | "warning" | "limit" | "unknown" | "blocked";
  reason?: BudgetFailure;
  /** 仅在能从实际运行范围证明时附带，不根据标题、目标或最近活动推断。 */
  source?:
    | { kind: "automation"; id: string; sessionId: string; started: boolean }
    | { kind: "background"; sessionId: string };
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

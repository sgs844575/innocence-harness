import { Decimal } from "decimal.js";
import type { BudgetPolicy } from "../../../../../shared/budgetIpc";
import type { BudgetDraft, BudgetErrors, BudgetTranslate } from "../contracts";

export const Amount = Decimal.clone({ precision: 700 });
export const money = (value: number): string => new Amount(value).toFixed();
export type Label = (key: string, values?: Record<string, string | number>) => string;
export const labels = (t: BudgetTranslate): Label => (key, values) =>
  t("budget.dialog." + key).replace(/\{(\w+)\}/g, (_, field: string) => String(values?.[field] ?? ""));

export function createBudgetDraft(policy?: BudgetPolicy): BudgetDraft {
  const { warnAt = null, stopAt = null } = policy ?? {};
  return {
    warnEnabled: warnAt !== null, warnAt: warnAt === null ? "" : money(warnAt),
    stopEnabled: stopAt !== null, stopAt: stopAt === null ? "" : money(stopAt),
  };
}

export function validateBudgetDraft(draft: BudgetDraft): { policy?: BudgetPolicy; errors: BudgetErrors } {
  const errors: BudgetErrors = {};
  const policy: BudgetPolicy = { warnAt: null, stopAt: null };
  for (const field of ["warnAt", "stopAt"] as const) {
    const warn = field === "warnAt";
    if (!(warn ? draft.warnEnabled : draft.stopEnabled)) continue;
    const text = draft[field].trim();
    const value = Number(text);
    // 桥只接收有限数。即使指数过小也不能把用户输入的正数静默改成零。
    if (!/^(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(text) || !Number.isFinite(value)
        || (value === 0 && (warn || /[1-9]/.test(text.split(/e/i)[0]!)))) {
      errors[field] = warn ? "budget.dialog.badWarn" : "budget.dialog.badStop";
    } else if (!new Amount(text).equals(value)) errors[field] = "budget.dialog.badValue";
    else policy[field] = value;
  }
  if (policy.warnAt !== null && policy.stopAt !== null && policy.warnAt >= policy.stopAt)
    errors.warnAt = "budget.dialog.badOrder";
  return Object.keys(errors).length ? { errors } : { policy, errors };
}

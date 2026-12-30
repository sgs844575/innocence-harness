import type { BudgetApi, BudgetAutomationCheck, BudgetChange, BudgetFailure, BudgetResult, BudgetSummary, BudgetTarget, BudgetUpdateRequest } from "../../../../shared/budgetIpc";

export type BudgetTranslate = (key: string) => string;
export interface BudgetSubject {
  target: BudgetTarget;
  name: string;
  related?: Pick<BudgetSubject, "target" | "name">;
}
export interface BudgetDialogProps {
  t: BudgetTranslate;
  subject: BudgetSubject;
  onMissingOpener?: () => void;
  automation?: { expected: BudgetAutomationCheck; phase: "ready" | "checking" | "invalid" };
  onClose: () => void;
  onManageModels?: () => void;
}
export interface BackgroundDialogProps {
  t: BudgetTranslate;
  workspaceRoot: string;
  onClose: () => void;
  onOpenSession: (id: string) => void;
  onManageModels?: () => void;
}
export interface BudgetDraft {
  warnAt: string;
  stopAt: string;
  warnEnabled: boolean;
  stopEnabled: boolean;
}
export type BudgetErrors = Partial<Record<"warnAt" | "stopAt", string>>;
export interface BudgetFieldsProps {
  t: BudgetTranslate;
  draft: BudgetDraft;
  errors: BudgetErrors;
  onChange: (draft: BudgetDraft) => void;
  disabled?: boolean;
  compact?: boolean;
}
export interface BudgetBinding {
  phase: "unavailable" | "loading" | "ready" | "failed";
  budget?: BudgetSummary;
  reason?: BudgetFailure;
  notice?: BudgetChange;
  saving: boolean;
  refresh: () => void;
  dismiss: () => void;
  update: (input: Omit<BudgetUpdateRequest, "target">) => Promise<BudgetResult>;
}
export type BudgetClient = BudgetApi;

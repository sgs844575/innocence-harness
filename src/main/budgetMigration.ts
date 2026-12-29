import { assertBudgetAdvance, decodeBudgetLedger } from "./budgetStoreFormat";
import { planDocumentMigration } from "./localDocumentMigration";

export function planBudgetMigration(fromRoot: string, toRoot: string) {
  return planDocumentMigration(fromRoot, toRoot, {
    name: "budgets.json",
    error: "Budget transfer unavailable",
    requiresDocument: true,
    decode: decodeBudgetLedger,
    revision: (document) => document.revision,
    pending: (document) => document.pending.length > 0,
    assertAdvance: assertBudgetAdvance,
  });
}

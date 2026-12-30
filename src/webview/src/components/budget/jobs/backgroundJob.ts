import type { BudgetPolicy } from "../../../../../shared/budgetIpc";
import type { Session } from "../../../../../shared/ipc";

export interface Receipt {
  jobId: string;
  sessionId: string;
  status: "working";
  temporaryRoot?: string;
}

/** 空串表示用户已核对本次使用专属临时目录，省略根可能触发旧宿主的默认值。 */
export function backgroundOptions(workspaceRoot: string, policy: BudgetPolicy) {
  return policy.warnAt === null && policy.stopAt === null ? { workspaceRoot } : { workspaceRoot, budget: policy };
}

const identifier = (value: unknown): value is string => typeof value === "string" && /^[a-zA-Z0-9_-]{1,128}$/.test(value);

export function confirmedReceipt(value: unknown): Receipt | undefined {
  if (!value || typeof value !== "object") return;
  const { jobId, sessionId, status, temporaryRoot } = value as Partial<Receipt>;
  if (temporaryRoot !== undefined && (typeof temporaryRoot !== "string" || !temporaryRoot.trim())) return;
  if (status === "working" && identifier(jobId) && identifier(sessionId)) return { jobId, sessionId, status, ...(temporaryRoot && { temporaryRoot }) };
}

export function receiptSession(rows: Session[], receipt: Receipt, root: string): Session | undefined {
  const matching = rows.filter((row) => row.id === receipt.sessionId);
  const found = matching[0];
  const expected = root || receipt.temporaryRoot || "";
  if (matching.length === 1 && found && !found.aux && (found.workspaceRoot ?? "") === expected) return found;
}

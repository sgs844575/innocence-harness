import type { AutomationDefinition } from "../../../../../shared/automationIpc";
import type { BudgetAutomationCheck, BudgetChange } from "../../../../../shared/budgetIpc";
import type { AutomationTarget } from "../../../state/automationTargets";
import type { AutomationControls } from "../../../state/useAutomationRun";
import type { AutomationListState } from "../../automation/useAutomationList";
import type { BudgetDialogProps, BudgetSubject } from "../contracts";

/** 预算打开时保留原身份，外部更新只参与校验，不把编辑稿改挂到另一个目标。 */
export interface AutomationBudgetSubject extends BudgetSubject {
  expected: BudgetAutomationCheck;
  generation?: number;
}

function validTime(n: number | undefined): n is number {
  return n !== undefined && Number.isSafeInteger(n) && n >= 0;
}

export function automationSubject(item: AutomationDefinition, target?: AutomationTarget): AutomationBudgetSubject {
  const { id, createdAt, updatedAt, targetSessionId } = item;
  const subject: AutomationBudgetSubject = {
    target: { kind: "automation", id: item.id }, name: item.name,
    expected: { id, createdAt, updatedAt, ...(targetSessionId !== undefined && { targetSessionId }) },
  };
  if (target && !item.targetUnavailable && validTime(target.createdAt) && validTime(target.generation) &&
      (targetSessionId === undefined || targetSessionId === target.value)) {
    subject.generation = target.generation;
    subject.expected.session = { id: target.value, createdAt: target.createdAt };
    subject.related = { target: { kind: "session", id: target.value }, name: target.label || target.value };
  }
  return subject;
}

export function sessionSubject(subject: AutomationBudgetSubject): AutomationBudgetSubject | undefined {
  const { expected, generation, related } = subject;
  return related && { ...related, expected, generation };
}

/** 刷新期间冻结写入。仅次数或运行阶段变化不使已核对的关联失效。 */
export function automationCheck(
  subject: AutomationBudgetSubject, catalog: AutomationListState, sessions: AutomationControls["sessions"],
): NonNullable<BudgetDialogProps["automation"]> {
  const { expected, generation } = subject;
  const { id, createdAt, updatedAt, targetSessionId, session } = expected;
  const live = catalog.rows.find((row) => row.id === id);
  const candidate = session && sessions.targets.find((row) => row.value === session.id);
  const invalid = !live || !validTime(createdAt) || !validTime(updatedAt) || catalog.phase === "failed" ||
    live.createdAt !== createdAt || live.updatedAt !== updatedAt || live.targetSessionId !== targetSessionId ||
    (session && (live.targetUnavailable || sessions.phase !== "ready" || !candidate ||
      candidate.createdAt !== session.createdAt || candidate.generation !== generation));
  const checking = catalog.phase !== "ready" || catalog.refreshing.has(id);
  return { expected, phase: invalid ? "invalid" : checking ? "checking" : "ready" };
}

/** 次数只取自已证明的实际来源。当前绑定的会话可能已被改动，不能据此反推。 */
export function automationBlock(id: string, notice?: BudgetChange) {
  if (notice?.event !== "blocked") return;
  const { target, source, reason } = notice;
  if (source?.kind !== "automation" || source.id !== id || typeof source.started !== "boolean" ||
      !source.sessionId || target.kind === "background" ||
      (target.kind === "automation" ? target.id !== id : target.id !== source.sessionId)) return;
  const detail = reason === "price" ? "stopPrice" : reason === "limit" ? "stopReason" :
    reason === "unknown" ? "unknown" : "storage";
  return { target, source, detail, stage: source.started ? "after" : "before" };
}

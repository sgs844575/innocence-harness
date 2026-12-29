import * as Dialog from "@radix-ui/react-dialog";
import { FilePenLine, Info, RefreshCw, Trash2, TriangleAlert } from "lucide-react";
import type { ApprovalChange, ApprovalCommand, PendingApprovalView } from "../../../../shared/pendingApprovalIpc";
import { canReviewApproval } from "../../state/pendingApproval";
import { Loading, RecoveryRow } from "./PendingRecord";
import { PendingApprovalDiff } from "./PendingApprovalDiff";
import { useScrollRegion } from "./useScrollRegion";
import { receivedAt, type Action, type ApprovalIssue, type Translate } from "./pendingRecoveryModel";
import "./pendingApproval.css";

type Decision = ApprovalCommand["action"];
interface Props {
  item: PendingApprovalView;
  t: Translate;
  locked: boolean;
  blocked: boolean;
  working?: Action;
  onAction(action: Decision): void;
}

function approvalSummary(item: PendingApprovalView, t: Translate) {
  const source = t("pendingRecovery.tool." + item.tool) + " · " + t("pendingRecovery.origin." + item.source);
  const workspace = item.workspaceRoot || t("pendingRecovery.noFolder");
  const action = item.change ? t("pendingRecovery.change." + item.change) : undefined;
  const impact = item.change && item.path ? t("pendingRecovery.effect." + item.change) : undefined;
  const preview = item.path ? [action, item.path].filter(Boolean).join(" ") : source;
  const eligible = canReviewApproval(item);
  const tag = eligible ? "notRun" : item.reason === "uncertain" ? "unchecked" :
    item.reason === "expired" ? "expiredTag" : "restricted";
  const reason = item.reason === "origin" && item.source === "subagent" ? "subagent" : item.reason ?? "unsupported";
  const warning = !eligible && item.reason !== "expired";
  return { source, workspace, action, impact, preview, tag, warning, reason, eligible };
}

export function PendingApproval({
  t, item, open, onToggle, locked, blocked, working, historyBlocked, error, onConfirm, onAction,
}: Props & {
  open: boolean;
  onToggle(): void;
  historyBlocked?: string;
  error?: ApprovalIssue | "saveFailed";
  onConfirm(): void;
}) {
  const summary = approvalSummary(item, t);
  const { eligible, action, impact, reason } = summary;
  const reviewing = working === "review";
  const notice = eligible ? historyBlocked ?? t("pendingRecovery.checkFirst") : t("pendingRecovery.approvalIssue." + reason);
  return (
    <RecoveryRow t={t} item={item} open={open} locked={locked} onToggle={onToggle} summary={summary}>
      {(item.path || action) && (
        <div className="pending-target">
          <FilePenLine size={15} strokeWidth={1.5} aria-hidden />
          {action && <strong>{action}</strong>}
          {item.path && <code className="min-w-0 select-text" dir="ltr">{item.path}</code>}
        </div>
      )}
      {impact && <p className="pending-note">{impact}</p>}
      {(!error || !eligible && error !== "approvalIssue." + reason) && <div role="note" className="pending-note-box" data-tone={!eligible ? "warning" : undefined}>
        <Info size={15} strokeWidth={1.5} aria-hidden /><p>{notice}</p>
      </div>}
      {error && <div role="alert" className="pending-note-box" data-tone="danger">
        <TriangleAlert size={15} strokeWidth={1.5} aria-hidden /><p>{t("pendingRecovery." + error)}</p>
      </div>}
      <div className="pending-actions">
        {eligible ? <>
          <button type="button" data-testid="pending-recovery-reject" className="pending-reject pending-destructive"
            disabled={blocked} onClick={onConfirm}>{t("pendingRecovery.deny")}</button>
          <button type="button" data-testid="pending-recovery-review" className="pending-review pending-primary ml-auto"
            aria-busy={reviewing} disabled={blocked || !!historyBlocked} onClick={() => onAction("review")}>
            {reviewing ? <Loading /> : <RefreshCw size={15} strokeWidth={1.5} aria-hidden />}
            {t(reviewing ? "pendingRecovery.checking" : "pendingRecovery.review")}
          </button>
        </> : (
          <button type="button" data-testid="pending-recovery-remove" className="pending-remove"
            disabled={blocked} onClick={onConfirm}>
            <Trash2 size={15} strokeWidth={1.5} aria-hidden />{t("pendingRecovery.remove")}
          </button>
        )}
      </div>
    </RecoveryRow>
  );
}

export function ApprovalConfirmation({ item, t, locked, blocked, working, changes, onCancel, onAction }: Props & {
  changes?: ApprovalChange[];
  onCancel(): void;
}) {
  const { source, workspace, action, impact, eligible } = approvalSummary(item, t);
  const scroll = useScrollRegion<HTMLDivElement>(locked, t);
  const { day, time } = receivedAt(item.createdAt, t);
  const hint = changes ? "fresh" : eligible ? "rejectBody" : "dropBody";
  const approving = working === "approve";
  const cancelling = working === "cancel";
  const saving = working === "remove" || working === "reject" || working === "deny";
  const decision = changes ? "deny" : eligible ? "reject" : "remove";
  return <>
    <div {...scroll} className="pending-confirmation scrollbar-thin" role="region" aria-label={t("pendingRecovery.approvalDetails")}>
      <Dialog.Description className="pending-note">{t("pendingRecovery." + hint)}</Dialog.Description>
      <dl>
        <dt>{t("pendingRecovery.from")}</dt><dd>{source}</dd>
        <dt>{t("pendingRecovery.when")}</dt><dd>{day}{time && " · " + time}</dd>
        <dt>{t("pendingRecovery.folder")}</dt><dd><code dir="ltr" className="select-text">{workspace}</code></dd>
        {action && <><dt>{t("pendingRecovery.action")}</dt><dd>{action}</dd></>}
        {item.path && <><dt>{t("pendingRecovery.file")}</dt><dd><code dir="ltr" className="select-text">{item.path}</code></dd></>}
        {impact && <><dt>{t("pendingRecovery.impact")}</dt><dd>{impact}</dd></>}
      </dl>
      {changes && <>
        <PendingApprovalDiff changes={changes} t={t} locked={locked} />
        <div role="note" className="pending-note-box">
          <Info size={15} strokeWidth={1.5} aria-hidden /><p>{t("pendingRecovery.onlyOne")}</p>
        </div>
        <p className="pending-note">{t("pendingRecovery.again")}</p>
      </>}
    </div>
    <footer>
      <button type="button" className="pending-cancel" data-testid="pending-recovery-cancel" disabled={locked}
        aria-busy={cancelling} onClick={onCancel}>
        {cancelling && <Loading />}{t(cancelling ? "pendingRecovery.working" : "chat.edit.cancel")}
      </button>
      <button type="button" className="pending-destructive ml-auto" data-testid={changes ? "pending-recovery-deny" : "pending-recovery-confirm"}
        disabled={blocked} aria-busy={saving} onClick={() => onAction(decision)}>
        {saving && <Loading />}{t(saving ? "pendingRecovery.working" : eligible ? "pendingRecovery.deny" : "pendingRecovery.remove")}
      </button>
      {changes && (
        <button type="button" className="pending-primary" data-testid="pending-recovery-approve"
          disabled={blocked} aria-busy={approving} onClick={() => onAction("approve")}>
          {approving && <Loading />}{t(approving ? "pendingRecovery.writing" : "pendingRecovery.approve")}
        </button>
      )}
    </footer>
  </>;
}

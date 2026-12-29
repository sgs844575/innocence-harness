import { ArrowUpRight, Check, CircleCheck, History, Minus, TriangleAlert, Undo2 } from "lucide-react";
import type { TurnReviewFile, TurnReviewHunk } from "../../../../shared/turnReviewIpc";
import type { Translate } from "./turnReviewModel";
import { fileDecision, pendingFile, reopenSelection, selectable } from "./turnReviewSelection";
import type { TurnRestore } from "./useTurnRestore";

type FileProps = { t: Translate; file: TurnReviewFile; restore: TurnRestore };
type TargetProps = FileProps & { hunk?: TurnReviewHunk };

export function ReviewChoice({ t, file, restore, hunk }: TargetProps) {
  if (!restore.enabled) return null;
  const status = hunk ? hunk.status : file.status;
  if (status === "accepted" || status === "restored") {
    const Icon = status === "accepted" ? CircleCheck : Undo2;
    return (
      <span className={`turn-review-check ${status === "accepted" ? "text-(--turn-review-add)" : "turn-review-meta"}`}
        title={t(`turnReview.${status}`)}><Icon size={15} strokeWidth={1.5} aria-hidden /></span>
    );
  }
  const valid = selectable(file, hunk);
  if (!valid && (hunk || !pendingFile(file))) return null;
  const checked = restore.selected.has(hunk ?? file);
  const mixed = !hunk && !checked && file.hunks.some((part) => restore.selected.has(part));
  const action = hunk ? `${t("turnReview.choosePart")} ${file.hunks.indexOf(hunk) + 1}` : t("turnReview.chooseFile");
  const label = valid ? `${action} · ${file.path}` : t("turnReview.partOnly");
  const reopened = restore.reopened?.path === file.path && restore.reopened.ref === hunk?.ref;
  return (
    <button
      ref={reopened ? restore.reopenFocus : undefined}
      type="button" className="turn-review-button turn-review-check" role="checkbox"
      aria-checked={mixed ? "mixed" : checked} aria-label={label} title={label} disabled={!valid || restore.busy}
      onClick={() => restore.toggle(file, hunk)}
    >
      <span aria-hidden>{mixed ? <Minus size={12} strokeWidth={1.5} /> : checked && <Check size={13} strokeWidth={1.5} />}</span>
    </button>
  );
}

export function ReviewDecision({ t, file, restore, hunk }: TargetProps) {
  const status = hunk ? hunk.status : fileDecision(file);
  if (!status) return null;
  const part = hunk ? t("turnReview.region").replace("{n}", String(file.hunks.indexOf(hunk) + 1)) : "";
  const label = [t("turnReview.reopen"), part, file.path].filter(Boolean).join(" · ");
  return <>
    <span className={status === "accepted" ? "text-(--turn-review-add)" : undefined}>{t(`turnReview.${status}`)}</span>
    {restore.enabled && reopenSelection(file, hunk) && (
      <button
        type="button" className="turn-review-button turn-review-micro turn-review-soft"
        title={label} aria-label={label} disabled={restore.busy} onClick={() => void restore.decide(file, hunk)}
      >{t("turnReview.reopen")}</button>
    )}
  </>;
}

export function FileMark({ t, file }: Pick<FileProps, "t" | "file">) {
  const status = fileDecision(file);
  const label = t(file.status === "conflict" ? "turnReview.diverged" : "turnReview.unavailable");
  return <>
    {(file.status === "conflict" || file.status === "unavailable") && <span title={label} className="text-(--turn-review-del)">
      <TriangleAlert size={14} strokeWidth={1.5} aria-hidden />
    </span>}
    {status && <span className="turn-review-tag">{t(`turnReview.${status}`)}</span>}
  </>;
}

export function FileCondition({ t, file, restore }: FileProps) {
  const partial = fileDecision(file) === "partialRestored";
  if (file.status === "conflict" || file.status === "unavailable") return <>
    {restore.enabled && file.status === "conflict" && file.comparable && file.id && <div>
      <button
        type="button" className="turn-review-button turn-review-soft turn-review-micro" disabled={restore.busy}
        aria-description={file.path} onClick={(event) => void restore.preview(event.currentTarget, file)}
      >
        {t("turnReview.after")}<ArrowUpRight size={12} strokeWidth={1.5} aria-hidden />
      </button>
    </div>}
    <div role="note" className="turn-review-notice turn-review-warning">
      <TriangleAlert size={15} strokeWidth={1.5} aria-hidden />
      {t(file.status === "unavailable" ? "turnReview.unavailable" : partial ? "turnReview.partialOverlap" : "turnReview.overlap")}
    </div>
  </>;
  if (file.status === "restored" || partial) return (
    <div className="turn-review-meta flex items-center gap-1">
      <History size={13} strokeWidth={1.5} aria-hidden />{t("turnReview.history")}
    </div>
  );
  if (!restore.enabled || file.status !== "pending" || !file.id) return null;
  return (
    <div className="turn-review-meta flex items-center gap-1">
      <Check size={13} strokeWidth={1.5} aria-hidden />{t("turnReview.latest")}
    </div>
  );
}

function selectionLabel({ selected, kind, hasHunks }: TurnRestore) {
  if (!selected.size) return hasHunks ? "selectHunks" : "selectHint";
  if (kind === "mixed") return "items";
  if (kind === "hunk") return selected.size === 1 ? "selectedHunk" : "selectedHunks";
  return selected.size === 1 ? "selectedFile" : "selectedFiles";
}

export function TurnRestoreActions({ t, restore }: { t: Translate; restore: TurnRestore }) {
  const { feedback, selected, enabled, hidden, conflict, busy, kind } = restore;
  if (!enabled && !feedback) return null;
  const success = feedback === "applied" || feedback === "cancelled" || feedback === "decided";
  const Icon = success ? CircleCheck : TriangleAlert;
  const restoreLabel = !selected.size || kind === "mixed" ? "restore" : kind === "hunk" ? "hunkRestore" : "fileRestore";
  return (
    <div className="turn-review-actions" ref={restore.actions}>
      {feedback && (
        <div
          className={`turn-review-notice scrollbar-thin ${success ? "turn-review-success" : "turn-review-warning"}`}
          role={success ? "status" : "alert"}
        >
          <Icon size={15} strokeWidth={1.5} aria-hidden />
          {t(`turnReview.result.${feedback}`)}
        </div>
      )}
      {enabled && <>
        <div className="flex min-w-0 flex-wrap items-center justify-between gap-1">
          <strong aria-live="polite" className="font-semibold">
            {t(`turnReview.${selectionLabel(restore)}`).replace("{n}", String(selected.size))}
          </strong>
          {selected.size > 0 && <button
            type="button" className="turn-review-button turn-review-micro" disabled={busy}
            onClick={() => { if (restore.clear()) restore.input.current?.focus(); }}
          >{t("turnReview.clearChoice")}</button>}
        </div>
        {hidden > 0 && <div className="turn-review-meta flex min-w-0 flex-wrap items-center gap-2">
          <span>{t("turnReview.filterHidden").replace("{n}", String(hidden))}</span>
          <button
            type="button" className="turn-review-button turn-review-micro turn-review-soft"
            disabled={busy} onClick={restore.clearFilter}
          >{t("turnReview.reveal")}</button>
        </div>}
        <div className="turn-review-controls flex min-w-0 gap-2">
          <button
            type="button" className="turn-review-button turn-review-primary" aria-busy={busy}
            disabled={restore.blocked} onClick={() => void restore.decide()}
            title={t("turnReview.acceptHint")} aria-description={t("turnReview.acceptHint")}
          >
            <Check size={14} strokeWidth={1.5} aria-hidden />{t("turnReview.accept")}
          </button>
          <button
            type="button" className="turn-review-button turn-review-soft" aria-busy={busy}
            disabled={restore.blocked || conflict} onClick={(event) => void restore.preview(event.currentTarget)}
            aria-description={conflict ? t("turnReview.conflictButton") : t("turnReview.restoreGuard")}
          >
            <Undo2 size={14} strokeWidth={1.5} aria-hidden />{t(`turnReview.${restoreLabel}`)}
          </button>
        </div>
        <p className="turn-review-meta">{t(conflict ? "turnReview.conflictButton" : "turnReview.acceptHint")}</p>
      </>}
    </div>
  );
}

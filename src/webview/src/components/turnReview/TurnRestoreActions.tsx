import { ArrowUpRight, Check, CircleCheck, History, TriangleAlert, Undo2 } from "lucide-react";
import type { TurnReviewFile } from "../../../../shared/turnReviewIpc";
import type { Translate } from "./turnReviewModel";
import type { TurnRestore } from "./useTurnRestore";

type FileProps = { t: Translate; file: TurnReviewFile; restore: TurnRestore };

export function FileChoice({ t, file, restore }: FileProps) {
  if (!restore.enabled) return null;
  if (file.status === "restored") return (
    <span className="turn-review-check turn-review-meta" title={t("turnReview.restored")}>
      <Undo2 size={15} strokeWidth={1.5} aria-hidden />
    </span>
  );
  if (!file.id || (file.status !== "pending" && file.status !== "conflict")) return null;
  const checked = restore.selected.has(file.id);
  const label = `${t("turnReview.chooseFile")} · ${file.path}`;
  return (
    <button
      type="button" className="turn-review-button turn-review-check" role="checkbox"
      aria-checked={checked} aria-label={label} title={label} disabled={restore.busy}
      onClick={() => restore.toggle(file)}
    >
      <span aria-hidden>{checked && <Check size={13} strokeWidth={1.5} />}</span>
    </button>
  );
}

export function FileMark({ t, file }: Pick<FileProps, "t" | "file">) {
  if (file.status === "restored") return <span className="turn-review-tag">{t("turnReview.restored")}</span>;
  if (file.status !== "conflict" && file.status !== "unavailable") return null;
  const label = t(file.status === "conflict" ? "turnReview.diverged" : "turnReview.unavailable");
  return (
    <span title={label} className="text-(--turn-review-del)">
      <TriangleAlert size={14} strokeWidth={1.5} aria-hidden />
    </span>
  );
}

export function FileCondition({ t, file, restore }: FileProps) {
  if (file.status === "restored") return (
    <div className="turn-review-meta flex items-center gap-1">
      <History size={13} strokeWidth={1.5} aria-hidden />{t("turnReview.history")}
    </div>
  );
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
      {t(file.status === "conflict" ? "turnReview.overlap" : "turnReview.unavailable")}
    </div>
  </>;
  if (!restore.enabled || file.status !== "pending" || !file.id) return null;
  return (
    <div className="turn-review-meta flex items-center gap-1">
      <Check size={13} strokeWidth={1.5} aria-hidden />{t("turnReview.latest")}
    </div>
  );
}

export function TurnRestoreActions({ t, restore }: { t: Translate; restore: TurnRestore }) {
  const { feedback, selected, enabled, hidden, conflict, busy } = restore;
  if (!enabled && !feedback) return null;
  const success = feedback === "applied" || feedback === "cancelled";
  const Icon = success ? CircleCheck : TriangleAlert;
  const label = !selected.size ? "selectHint" : selected.size === 1 ? "selectedFile" : "selectedFiles";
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
            {t(`turnReview.${label}`).replace("{n}", String(selected.size))}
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
        <button
          type="button" className="turn-review-button turn-review-primary" aria-busy={busy}
          disabled={restore.blocked} onClick={(event) => void restore.preview(event.currentTarget)}
          aria-description={conflict ? t("turnReview.conflictButton") : t("turnReview.restoreGuard")}
        >
          <Undo2 size={14} strokeWidth={1.5} aria-hidden />{t("turnReview.fileRestore")}
        </button>
        <p className="turn-review-meta">{t(conflict ? "turnReview.conflictButton" : "turnReview.restoreGuard")}</p>
      </>}
    </div>
  );
}

import * as Dialog from "@radix-ui/react-dialog";
import { CodeXml, FileBox, FileDiff, ShieldCheck, TriangleAlert, X } from "lucide-react";
import { useLayoutEffect, useRef } from "react";
import { flushSync } from "react-dom";
import { ReviewDiff } from "./TurnReviewFiles";
import { reviewHunk, type Translate } from "./turnReviewModel";
import type { TurnRestore } from "./useTurnRestore";

type Detail = NonNullable<TurnRestore["dialog"]>;

const actions = {
  modified: "turnReview.restoreFile",
  created: "turnReview.removeNew",
  deleted: "turnReview.recoverFile",
};

function Approval({ t, title, detail }: {
  t: Translate;
  title: string;
  detail: Extract<Detail, { state: "approval" }>;
}) {
  return <>
    <div className="grid min-w-0 gap-1">
      <div className="turn-review-note flex min-w-0 items-center gap-2">
        <ShieldCheck className="shrink-0" size={15} strokeWidth={1.5} aria-hidden />
        <span>{t("turnReview.permission")} · {title}</span>
      </div>
      <code dir="ltr" className="font-mono text-(length:--font-size-small) whitespace-pre-wrap">{detail.workspaceRoot}</code>
    </div>
    <ul className="turn-review-approval-items scrollbar-thin">
      {detail.files.map((file) => (
        <li key={file.path}>
          <code dir="ltr" className="font-mono whitespace-pre-wrap">{file.path}</code>
          {file.hunks ? file.hunks.map(({ index, line }) => (
            <span className="turn-review-note" key={index}>
              {t("turnReview.restorePart")} · {t("turnReview.region").replace("{n}", String(index))} · {t("turnReview.line").replace("{n}", String(line))}
            </span>
          )) : <span className="turn-review-note">{t(actions[file.change])}</span>}
        </li>
      ))}
    </ul>
    {detail.files.some((file) => !file.hunks) && <div className="turn-review-notice" role="note">
      <FileDiff size={15} strokeWidth={1.5} aria-hidden />{t("turnReview.fileWarn")}
    </div>}
    {detail.files.some((file) => file.hunks) && <div className="turn-review-notice" role="note">
      <CodeXml size={15} strokeWidth={1.5} aria-hidden />{t("turnReview.partWarn")}
    </div>}
    <Dialog.Description className="turn-review-note">{t("turnReview.keep")}</Dialog.Description>
    <p className="turn-review-note">{t("turnReview.recheck")}</p>
  </>;
}

function Comparison({ t, detail }: { t: Translate; detail: Extract<Detail, { state: "comparison" }> }) {
  return <>
    <code dir="ltr" className="min-w-0 font-mono whitespace-pre-wrap">{detail.path}</code>
    <Dialog.Description className="turn-review-note">
      {t(detail.partial ? "turnReview.partialNote" : "turnReview.currentNote")}
    </Dialog.Description>
    {detail.kind === "text" && detail.hunks.length > 0
      ? detail.hunks.map((hunk) => <ReviewDiff key={hunk.ref} t={t} hunk={reviewHunk(hunk)} />)
      : <div role="note" className="turn-review-notice">
          <FileBox size={15} strokeWidth={1.5} aria-hidden />{t("turnReview.noPreview")}
        </div>}
    <div role="note" className="turn-review-notice turn-review-warning">
      <TriangleAlert size={15} strokeWidth={1.5} aria-hidden />
      {t(detail.partial ? "turnReview.partialOverlap" : "turnReview.overlap")}
    </div>
  </>;
}

export function TurnRestoreDialog({ t, title, restore, dialog }: {
  t: Translate;
  title: string;
  restore: TurnRestore;
  dialog: Detail;
}) {
  const content = useRef<HTMLDivElement>(null);
  const primaryFocus = useRef<HTMLButtonElement>(null);
  const keyboardReturn = useRef(false);
  const approval = dialog.state === "approval";
  const Icon = approval ? ShieldCheck : FileDiff;
  useLayoutEffect(() => {
    // 所有按钮禁用时让弹窗自身接管焦点，保留双向 Tab 循环。
    if (restore.busy) content.current?.focus({ preventScroll: true });
  }, [restore.busy]);
  return (
    <Dialog.Root open onOpenChange={(open) => { if (!open && !restore.busy) restore.close(); }}>
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 z-50 bg-(--color-markdown-table-backdrop)" />
        <Dialog.Content
          ref={content} aria-modal="true" aria-busy={restore.busy}
          onOpenAutoFocus={(event) => { event.preventDefault(); primaryFocus.current?.focus(); }}
          onCloseAutoFocus={(event) => { event.preventDefault(); if (!keyboardReturn.current) restore.returnFocus(); }}
          onInteractOutside={(event) => { if (approval) event.preventDefault(); }}
          onEscapeKeyDown={(event) => {
            if (event.defaultPrevented) return;
            event.preventDefault();
            if (restore.busy || event.repeat || event.isComposing || event.keyCode === 229) return;
            // 移除焦点锁后立即交还原入口，防止弹层的异步归焦覆盖后续 Esc 的落点。
            keyboardReturn.current = true;
            flushSync(restore.escapeDialog);
            restore.returnFocus();
          }}
          className="turn-review-dialog modal-in fixed top-1/2 left-1/2 z-50 -translate-x-1/2 -translate-y-1/2"
        >
          <header className="flex shrink-0 items-center gap-2">
            <Icon size={19} strokeWidth={1.5} aria-hidden />
            <Dialog.Title className="min-w-0 flex-1 text-(length:--font-size-heading) font-semibold">
              {t(approval ? "turnReview.approveQ" : dialog.partial ? "turnReview.comparePartial" : "turnReview.compare")}
            </Dialog.Title>
            <Dialog.Close
              className="turn-review-button turn-review-icon" aria-label={t("turnReview.close")}
              title={t("turnReview.close")} disabled={restore.busy}
            ><X size={15} strokeWidth={1.5} aria-hidden /></Dialog.Close>
          </header>
          <div className="scrollbar-thin grid min-h-0 grid-cols-1 gap-3 overflow-y-auto">
            {approval ? <Approval t={t} title={title} detail={dialog} /> : <Comparison t={t} detail={dialog} />}
          </div>
          <footer className="flex shrink-0 flex-wrap justify-end gap-2">
            <Dialog.Close
              ref={primaryFocus} disabled={restore.busy}
              className={`turn-review-button ${approval ? "turn-review-soft" : "turn-review-primary"}`}
            >{t(approval ? "turnReview.cancel" : "turnReview.done")}</Dialog.Close>
            {approval && <button
              type="button" className="turn-review-button turn-review-primary" disabled={restore.busy}
              onClick={() => void restore.answer(true)}
            >{t("turnReview.approve")}</button>}
          </footer>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

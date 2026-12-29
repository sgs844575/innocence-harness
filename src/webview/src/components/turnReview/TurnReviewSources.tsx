import * as Dialog from "@radix-ui/react-dialog";
import { Info, X } from "lucide-react";
import { useRef } from "react";
import type { TurnReviewFile } from "../../../../shared/turnReviewIpc";
import { sourceLabel, type Translate } from "./turnReviewModel";

export function TurnReviewSources({ t, title, files, writable, busy }: {
  t: Translate;
  title: string;
  files: readonly TurnReviewFile[];
  writable: boolean;
  busy: boolean;
}) {
  const done = useRef<HTMLButtonElement>(null);
  const info = t("turnReview.snapshotInfo");
  return (
    <Dialog.Root>
      <Dialog.Trigger className="turn-review-button turn-review-icon" aria-label={info} title={info} disabled={busy}>
        <Info size={15} strokeWidth={1.5} aria-hidden />
      </Dialog.Trigger>
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 z-50 bg-(--color-markdown-table-backdrop)" />
        <Dialog.Content
          aria-modal="true"
          onOpenAutoFocus={(event) => { event.preventDefault(); done.current?.focus(); }}
          className="turn-review-dialog modal-in fixed top-1/2 left-1/2 z-50 -translate-x-1/2 -translate-y-1/2"
        >
          <header className="flex shrink-0 items-center gap-2">
            <Info size={19} strokeWidth={1.5} aria-hidden />
            <Dialog.Title className="min-w-0 flex-1 text-(length:--font-size-heading) font-semibold">{info}</Dialog.Title>
            <Dialog.Close className="turn-review-button turn-review-icon" aria-label={t("turnReview.close")} title={t("turnReview.close")}>
              <X size={15} strokeWidth={1.5} aria-hidden />
            </Dialog.Close>
          </header>
          <div className="scrollbar-thin grid min-h-0 gap-3 overflow-y-auto">
            <h3 className="font-semibold">{title}</h3>
            <Dialog.Description>{t("turnReview.scopeLong")}</Dialog.Description>
            {files.length > 0 && <ul className="grid min-w-0 gap-2">
              {files.map((file) => (
                <li key={file.path} className="grid min-w-0 gap-1">
                  <code className="font-mono">{file.path}</code>
                  <span className="turn-review-note">{sourceLabel(file, t)} · {t("turnReview.sourceNote")}</span>
                </li>
              ))}
            </ul>}
            <p className="turn-review-note">{t(writable ? "turnReview.keepHistory" : "turnReview.readNote")}</p>
            {writable && <p className="turn-review-note">{t("turnReview.acceptHint")} {t("turnReview.restoreGuard")}</p>}
          </div>
          <footer className="flex shrink-0 justify-end">
            <Dialog.Close ref={done} className="turn-review-button turn-review-primary">{t("turnReview.done")}</Dialog.Close>
          </footer>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

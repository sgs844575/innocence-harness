import { useLayoutEffect, useRef } from "react";
import * as Dialog from "@radix-ui/react-dialog";
import { ArchiveRestore, CircleAlert, CircleCheck, Folder, FolderInput, LoaderCircle, RotateCw, X } from "lucide-react";
import type { DataRootFailure } from "../../../../../shared/dataRootMigration";

type Phase = "checking" | "review" | "verifying" | "copying" | "success" | "error";
export interface RootState {
  phase: Phase;
  current: string;
  target: string;
  additional?: number;
  error?: DataRootFailure;
}
const reason: Record<DataRootFailure, string> = {
  unknown: "unknownInfo", conflict: "mismatch", same: "sameInfo", nested: "nestedInfo",
  readOnly: "readOnlyInfo", unsafe: "unsafeInfo", changed: "changedInfo", busy: "busyInfo",
  copy: "copyError", unclear: "unclearInfo",
};
const control = "min-h-8 rounded-(--radius-control-sm) px-3 text-[13px] transition-colors duration-(--duration-quick) hover:bg-(--color-hover) focus-visible:outline-2 focus-visible:outline-(--color-accent) motion-reduce:transition-none";
const primary = control + " bg-(--color-brand) text-(--color-inverse) hover:bg-(--color-brand-hover)";
const secondary = control + " border border-(--color-border) bg-(--color-surface)";
const locked = (phase: Phase) => phase === "verifying" || phase === "copying" || phase === "success";

export function DataRootDialog({ state, t, close, retry, another, confirm, opener }: {
  state: RootState;
  t: (key: string) => string;
  close(): void; retry(): void; another(): void; confirm(): void;
  opener: HTMLElement | null;
}) {
  const { phase, current, target, additional, error } = state;
  const cancel = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const label = (key: string) => t("settings.general.dataRoot." + key);
  const unclear = error === "unclear";
  const cannotClose = locked(phase);
  const mayRetry = error && ["unknown", "changed", "readOnly", "busy", "copy"].includes(error);
  const title = phase === "review" ? "confirmRoot" : phase === "success" ? "successTitle" :
    unclear ? "unclearTitle" : error ? "cannot" : "inspectTitle";
  const focus = () => (cancel.current ?? panel.current)?.focus({ preventScroll: true });
  useLayoutEffect(focus, [phase]);
  const summary = additional === 0 ? "noneExtra" : additional === 1 ? "additionalOne" : "additional";
  const detail = additional === 1 ? "retentionOne" : "retention";
  return <Dialog.Root open onOpenChange={(open) => { if (!open && !cannotClose) close(); }}>
    <Dialog.Portal>
      <Dialog.Overlay className="fixed inset-0 z-50 bg-(--color-markdown-table-backdrop)" />
      <Dialog.Content ref={panel} tabIndex={-1} data-testid="data-root-dialog" aria-describedby={undefined}
        aria-busy={cannotClose && phase !== "success"}
        className="modal-in fixed top-1/2 left-1/2 z-50 flex max-h-[calc(100dvh-2rem)] w-[min(540px,calc(100vw-2rem))] -translate-x-1/2 -translate-y-1/2 flex-col overflow-hidden rounded-(--radius-pop) border border-(--color-border) bg-(--color-popup) text-(--color-foreground) shadow-(--shadow-pop) outline-none"
        onOpenAutoFocus={event => { event.preventDefault(); focus(); }}
        onCloseAutoFocus={event => { event.preventDefault(); if (opener?.isConnected) opener.focus({ preventScroll: true }); }}
        onInteractOutside={event => event.preventDefault()}
        onEscapeKeyDown={event => {
          event.preventDefault();
          if (!cannotClose && !event.repeat && !event.isComposing && event.keyCode !== 229) close();
        }}
        onKeyDownCapture={event => {
          if ((event.key === "Enter" || event.key === " ") && (event.repeat || event.nativeEvent.isComposing || event.keyCode === 229)) event.preventDefault();
        }}
        onClickCapture={event => { if (event.detail > 1) { event.preventDefault(); event.stopPropagation(); } }}>
        <header className="flex shrink-0 items-center justify-between gap-2 border-b border-(--color-hairline) px-5 py-4">
          <Dialog.Title className="text-[16px] font-semibold text-(--color-foreground-strong)">{label(title)}</Dialog.Title>
          {!cannotClose && <button type="button" onClick={close} className={control + " grid size-8 place-items-center px-0"} aria-label={label("close")}>
            <X size={16} strokeWidth={1.5} />
          </button>}
        </header>
        <div role="region" aria-label={label(title)} tabIndex={cannotClose ? -1 : 0}
          className="scrollbar-thin min-h-0 overflow-y-auto p-5 text-[13px] leading-relaxed text-(--color-muted)">
          <dl className="mb-5 grid gap-3">
            {([["from", current, Folder], ["to", target, FolderInput]] as const).map(([key, value, Icon]) => value &&
              <div key={key} className="grid grid-cols-[16px_112px_minmax(0,1fr)] items-start gap-2 max-[540px]:grid-cols-[16px_minmax(0,1fr)]">
                <Icon size={15} strokeWidth={1.5} className="mt-1" aria-hidden /><dt>{label(key)}</dt>
                <dd className="min-w-0 font-mono wrap-anywhere text-(--color-foreground-strong) max-[540px]:col-start-2">{value}</dd>
              </div>)}
          </dl>
          {phase === "review" && additional !== undefined ? <>
            <section className="rounded-(--radius-pop) border border-(--color-hairline) bg-(--color-hover) p-4">
              <h3 className="flex items-start gap-2 text-[14px] font-semibold text-(--color-foreground-strong)">
                <ArchiveRestore size={17} strokeWidth={1.5} className="mt-0.5 shrink-0" aria-hidden />
                {label(summary).replace("{n}", String(additional))}
              </h3>
              {additional > 0 && <p className="mt-2">{label(detail)}</p>}
              <p className="mt-2">{label("existingData")}</p>
            </section>
            <p className="mt-4 flex items-start gap-2"><RotateCw size={15} className="mt-1 shrink-0" aria-hidden />{label("restartNotice")}</p>
          </> : error ? <p role="alert" className="flex items-start gap-2 text-(--color-tool-err)">
            <CircleAlert size={16} className="mt-1 shrink-0" aria-hidden />{label(reason[error])}
          </p> : <p role="status" className="flex items-center gap-2">
            {phase === "success" ? <CircleCheck size={16} className="text-(--color-tool-ok)" /> :
              <LoaderCircle size={16} className="shrink-0 animate-spin motion-reduce:animate-none" />}
            {label(phase === "success" ? "successInfo" : phase === "copying" ? "copyHint" : phase === "verifying" ? "verifying" : "checkHint")}
          </p>}
        </div>
        {!cannotClose && <footer className="flex shrink-0 flex-wrap items-center justify-end gap-2 border-t border-(--color-hairline) px-4 py-3 sm:px-5">
          {phase !== "checking" && !unclear && <button className={control + " mr-auto px-1"} type="button" onClick={another}>{label("chooseOther")}</button>}
          <button type="button" ref={cancel} onClick={close} className={secondary}>{label(unclear ? "close" : "cancel")}</button>
          {phase === "review" && <button type="button" onClick={confirm} className={primary}>{label("keep")}</button>}
          {mayRetry && <button type="button" onClick={retry} className={primary}>{label("recheck")}</button>}
        </footer>}
      </Dialog.Content>
    </Dialog.Portal>
  </Dialog.Root>;
}

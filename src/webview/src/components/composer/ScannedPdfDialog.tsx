import * as Dialog from "@radix-ui/react-dialog";
import { ArrowLeft, ArrowRight, Check, ChevronLeft, ChevronRight, CircleAlert, FileText, FileWarning, Image, LoaderCircle, X, ZoomIn } from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent } from "react";
import { MAX_PDF_PAGES } from "@innocenceharness/attachment-runtime";
import type { AttachmentPart, AttachmentRepresentation } from "../../../../shared/ipc";
import { pageNames, scanSize, type Translate } from "../../lib/scannedPdf";
import { contentUrl } from "./contentUrl";
import { useScannedPages, type PageImage } from "./useScannedPages";
import "./scannedPdf.css";

const BATCH = 4;
interface Props {
  part: AttachmentPart;
  t: Translate;
  onClose(): void;
  onApply?(pages: AttachmentRepresentation[]): void;
  trigger: HTMLElement | null;
}

function Tick({ on }: { on: boolean }) {
  return <span className="scan-tick" aria-hidden>{on && <Check size={14} />}</span>;
}

function Page({ t, image, onError }: { t: Translate; image?: PageImage; onError(): void }) {
  if (!image) return <span className="scan-loading"><LoaderCircle size={18} aria-hidden />{t("composer.attach.pagePending")}</span>;
  if (image === "failed") return <span className="scan-unavailable"><FileWarning size={22} aria-hidden />{t("composer.attach.pageError")}</span>;
  return <img src={contentUrl(image.content.key)} alt="" onError={onError} />;
}

export function ScannedPdfDialog({ part, t, onClose, onApply, trigger }: Props) {
  const pages = useScannedPages(part, onApply);
  const { count, selected, readOnly, busy, images, load } = pages;
  const [batch, setBatch] = useState(0);
  const [zoom, setZoom] = useState<number>();
  const [number, setNumber] = useState<string>();
  const [invalid, setInvalid] = useState(false);
  const body = useRef<HTMLDivElement>(null);
  const cancel = useRef<HTMLButtonElement>(null);
  const back = useRef<HTMLButtonElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const focus = useRef<string | null>(null);
  const label = (key: string, n?: number) => t("composer.attach." + key).replace("{n}", String(n ?? ""));
  const order = readOnly ? selected : Array.from({ length: count }, (_, i) => i + 1);
  const start = batch * BATCH;
  const visible = order.slice(start, start + BATCH);
  const position = zoom ? order.indexOf(zoom) : -1;
  const chosen = (page: number) => selected.includes(page);
  const title = zoom ? label("preview", zoom) : label(readOnly ? "reviewImages" : "select");
  const summary = selected.length ? pageNames(selected, t) : "";
  const failedPage = selected.find(n => images.get(n) === "failed");
  const failed = zoom ? images.get(zoom) === "failed" ? zoom : undefined :
    failedPage ?? visible.find(n => images.get(n) === "failed");
  const issue = pages.error || (readOnly && !selected.length && "composer.attach.badPages");
  const warning = invalid ? label("badRange", count) : issue ? t(issue).replace("{n}", String(MAX_PDF_PAGES)) :
    failed ? label(readOnly ? "sentPageError" : "pageFailure", failed) : "";
  const valid = !busy && count && !invalid && !issue && !failedPage && selected.length > 0;

  useEffect(() => {
    if (readOnly || !count) return;
    let active = true;
    // 离开当前批次后停止后续请求。回执可复用，不把整份文档解码到界面。
    void (async () => {
      const pending = zoom ? [zoom] : visible;
      for (const page of pending) {
        if (!active) return;
        await load(page);
      }
    })();
    return () => { active = false; };
  }, [batch, count, zoom, readOnly, load]);

  useLayoutEffect(() => {
    if (!focus.current) return;
    const target = focus.current === "back" ? back.current :
      body.current?.querySelector<HTMLButtonElement>(focus.current);
    focus.current = null;
    if (body.current) body.current.scrollTop = 0;
    (target && !target.disabled ? target : cancel.current)?.focus();
  }, [batch, zoom]);

  function show(page: number, enlarge: boolean) {
    if (busy || !order.includes(page)) return;
    const index = Math.floor(order.indexOf(page) / BATCH);
    const selector = zoom || readOnly ? `[data-zoom="${page}"]` : `[data-select="${page}"]`;
    if (enlarge) focus.current = "back";
    else if (zoom || index !== batch) focus.current = selector;
    else body.current?.querySelector<HTMLButtonElement>(selector)?.focus();
    setBatch(index);
    setZoom(enlarge ? page : undefined);
    setInvalid(false);
    setNumber(undefined);
  }

  function jump() {
    const value = input.current?.value.trim() ?? "";
    if (!/^\d+$/.test(value) || Number(value) < 1 || Number(value) > count) {
      setInvalid(true);
      input.current?.select();
      return;
    }
    show(Number(value), false);
  }

  function dismiss() {
    if (zoom) { show(zoom, false); return; }
    pages.cancel();
    onClose();
  }

  function keys(event: KeyboardEvent<HTMLDivElement>) {
    event.stopPropagation();
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    if (event.repeat && ["Enter", " ", "Escape"].includes(event.key)) { event.preventDefault(); return; }
    if (event.target === input.current) {
      if (event.key === "Enter") { event.preventDefault(); jump(); }
      return;
    }
    if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
    const index = zoom ? position : order.indexOf(Number((event.target as HTMLElement).dataset.select));
    if (index < 0) return;
    event.preventDefault();
    show(order[index + (event.key === "ArrowLeft" ? -1 : 1)], !!zoom);
  }

  const toggle = (page: number) => { setInvalid(false); pages.toggle(page); };
  const preview = (n: number) => <Page t={t} image={images.get(n)} onError={() => pages.missing(n)} />;
  const meta = readOnly ? selected.length === 1 ? label("oneImage") : label("pagesCount", selected.length) :
    count ? label("pcount", count) : "";
  return <Dialog.Root open onOpenChange={open => { if (!open) dismiss(); }}>
    <Dialog.Portal>
      <Dialog.Overlay className="scan-overlay" />
      <Dialog.Content className="scan-dialog" data-zoomed={!!zoom} tabIndex={-1} aria-modal aria-busy={busy} aria-describedby={undefined}
        onOpenAutoFocus={event => { event.preventDefault(); cancel.current?.focus(); }}
        onCloseAutoFocus={event => {
          event.preventDefault();
          if (trigger?.isConnected && !trigger.closest("[hidden], [inert]")) trigger.focus({ preventScroll: true });
        }}
        onEscapeKeyDown={event => {
          if (event.repeat || event.isComposing || event.keyCode === 229 || zoom) {
            event.preventDefault();
            if (zoom && !event.repeat && !event.isComposing && event.keyCode !== 229) dismiss();
          }
        }}
        onInteractOutside={event => event.preventDefault()} onKeyDown={keys}
        onClickCapture={event => { if (event.detail > 1) { event.preventDefault(); event.stopPropagation(); } }}>
        <header>
          <div className="min-w-0 flex-1">
            <Dialog.Title>{title}</Dialog.Title>
            <div className="scan-meta">
              <FileText size={15} aria-hidden /><span title={part.name}>{part.name}</span>
              <span>{[meta, scanSize(part)].filter(Boolean).join(" · ")}</span>
            </div>
          </div>
          <button type="button" aria-label={label("close")} onClick={dismiss}><X size={16} aria-hidden /></button>
        </header>
        <div className="scan-body scrollbar-thin" role="region" aria-label={title} tabIndex={0} ref={body}>
          {zoom ? preview(zoom) : <>
            {!order.length && !issue && <div role="status" className="scan-loading"><LoaderCircle size={18} aria-hidden />{label("loadingPages")}</div>}
            {order.length > BATCH && <div className="scan-pager">
              <button type="button" aria-label={label("batchPrev")} disabled={!start || busy} onClick={() => show(order[start - BATCH], false)}>
                <ChevronLeft size={16} aria-hidden />
              </button>
              <span>{start + 1}{visible.length > 1 && `–${start + visible.length}`} / {order.length}</span>
              <button type="button" aria-label={label("batchNext")} disabled={start + BATCH >= order.length || busy}
                onClick={() => show(order[start + BATCH], false)}><ChevronRight size={16} aria-hidden /></button>
              {!readOnly && <>
                <input ref={input} inputMode="numeric" aria-label={label("pageNumber")} aria-invalid={invalid} disabled={busy}
                  value={number ?? String(visible[0])} onChange={event => { setNumber(event.target.value); setInvalid(false); }} />
                <button type="button" className="scan-secondary" disabled={busy} onClick={jump}>{label("go")}</button>
              </>}
            </div>}
            <ol className="scan-grid">{visible.map(page => {
              const on = chosen(page);
              const unavailable = images.get(page) === "failed";
              return <li key={page} data-page={page}>
                <button type="button" className="scan-thumb" data-select={page} aria-pressed={readOnly ? undefined : on}
                  aria-label={label("pnum", page)}
                  disabled={busy || unavailable && (readOnly || !on)} onClick={() => readOnly ? show(page, true) : toggle(page)}>
                  {preview(page)}{!readOnly && <Tick on={on} />}
                </button>
                <div className="scan-caption">
                  <span>{label("pnum", page)}</span>
                  <button type="button" aria-label={label("preview", page)} data-zoom={page}
                    disabled={busy || unavailable} onClick={() => show(page, true)}><ZoomIn size={15} aria-hidden /></button>
                </div>
              </li>;
            })}</ol>
            {!readOnly && count > 0 && <p className="scan-rule"><Image size={15} aria-hidden />{label("scanRule")}</p>}
          </>}
        </div>
        {warning && <div className="scan-warning">
          <span role="alert"><CircleAlert size={15} aria-hidden />{warning}</span>
          {issue && (!count || issue !== "composer.attach.badPages") && !readOnly && <button type="button" onClick={pages.retryCount}>{label("retry")}</button>}
          {!invalid && !issue && !readOnly && failed && <button type="button" onClick={() => pages.retry(failed)}>{label("retryPage", failed)}</button>}
        </div>}
        <footer>
          {zoom ? <>
            <button type="button" ref={back} onClick={() => show(zoom, false)}><ChevronLeft size={15} aria-hidden />{label("backPages")}</button>
            <span className="flex-1" />
            <button type="button" aria-label={label("pagePrev")} disabled={position <= 0} onClick={() => show(order[position - 1], true)}><ArrowLeft size={15} aria-hidden /></button>
            <strong>{label("pnum", zoom)}</strong>
            <button type="button" aria-label={label("pageNext")} disabled={position >= order.length - 1} onClick={() => show(order[position + 1], true)}><ArrowRight size={15} aria-hidden /></button>
            {!readOnly && <button type="button" className="scan-secondary scan-toggle" aria-pressed={chosen(zoom)}
              disabled={!!failed && !chosen(zoom)} onClick={() => toggle(zoom)}>
              <Tick on={chosen(zoom)} />{label(chosen(zoom) ? "dropPage" : "choosePage")}
            </button>}
          </> : <>
            {!readOnly && <div role="status" className={busy ? "scan-loading" : "scan-selected"}>
              {busy ? <><LoaderCircle size={15} aria-hidden />{label("renderBusy")}</> : <>
                <strong>{label("selected", selected.length)}</strong>
                {selected.length > 0 && <span className="truncate" title={summary}>{summary}</span>}
              </>}
            </div>}
            <span className="flex-1" />
            <button ref={cancel} type="button" className="scan-secondary" onClick={dismiss}>{label(readOnly ? "close" : "cancel")}</button>
            {!readOnly && <button type="button" className="scan-primary" disabled={!valid} title={label("pageHelper")}
              onClick={() => { cancel.current?.focus(); void pages.submit(); }}>{label(part.representations.length ? "update" : "confirm")}</button>}
          </>}
        </footer>
      </Dialog.Content>
    </Dialog.Portal>
  </Dialog.Root>;
}

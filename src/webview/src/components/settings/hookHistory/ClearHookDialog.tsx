import { useLayoutEffect, useRef, useState } from "react";
import * as Dialog from "@radix-ui/react-dialog";
import { CircleAlert, Info, LoaderCircle, MessageSquareText, Trash2, X } from "lucide-react";
import type { HistoryView } from "./historyState";

interface Props {
  confirm: NonNullable<HistoryView["confirm"]>;
  name: string;
  tokens: string[];
  checking?: boolean;
  label: (key: string) => string;
  clear: () => Promise<void>;
  cancel: () => void;
}

export function ClearHookDialog({ confirm, name, tokens, label, checking, clear, cancel }: Props) {
  const root = useRef<HTMLDivElement>(null);
  const region = useRef<HTMLDivElement>(null);
  const back = useRef<HTMLButtonElement>(null);
  const [scroll, setScroll] = useState(false);
  const { busy, failed } = confirm;
  const count = confirm.tokens.length;
  const fresh = tokens.filter(value => !confirm.tokens.includes(value)).length;

  useLayoutEffect(() => {
    if (busy) root.current?.focus();
    else if (failed) back.current?.focus();
  }, [busy, failed]);
  useLayoutEffect(() => {
    const el = region.current;
    if (!el) return;
    const update = () => setScroll(el.scrollHeight > el.clientHeight);
    update();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(update);
    observer.observe(el);
    return () => observer.disconnect();
  }, [name, fresh, failed]);

  return <Dialog.Root open onOpenChange={open => { if (!open) cancel(); }}>
    <Dialog.Portal>
      <Dialog.Overlay className="hh-shade" data-hook-clear="" onMouseDown={event => event.preventDefault()} onClick={cancel} />
      <Dialog.Content ref={root} className="hh-dialog" tabIndex={-1} aria-busy={busy}
        data-testid="hook-clear-dialog" data-hook-clear=""
        onOpenAutoFocus={event => { event.preventDefault(); back.current?.focus(); }}
        onCloseAutoFocus={event => event.preventDefault()}
        onInteractOutside={event => event.preventDefault()}
        onFocusCapture={event => { if (busy && event.target !== event.currentTarget) root.current?.focus(); }}
        onMouseDown={event => { if (busy) event.preventDefault(); }}
        onEscapeKeyDown={event => { if (busy || event.isComposing || event.repeat) event.preventDefault(); }}
        onKeyDownCapture={event => {
          if (busy && event.key === "Tab" || event.repeat && (event.key === "Enter" || event.key === " "))
            event.preventDefault();
        }}>
        <header>
          <Trash2 size={18} aria-hidden />
          <Dialog.Title>{label("clearTitle")}</Dialog.Title>
          <Dialog.Close disabled={busy} className="hh-icon" aria-label={label("close")}><X size={16} aria-hidden /></Dialog.Close>
        </header>
        <div className="hh-body scrollbar-thin" role="region" ref={region} aria-label={label("clearTitle")}
          tabIndex={busy ? undefined : scroll ? 0 : -1}>
          <div className="hh-chat"><MessageSquareText size={16} aria-hidden /><strong>{name}</strong></div>
          <Dialog.Description>{label(count === 1 ? "clearOne" : "clearCopy").replace("{n}", String(count))}</Dialog.Description>
          <p className="hh-kept">{label("clearKept")}</p>
          {fresh > 0 && <div className="hh-notice" role="status">
            <Info size={15} aria-hidden />{label(fresh === 1 ? "clearNew" : "clearFresh").replace("{n}", String(fresh))}
          </div>}
        </div>
        {failed && <div className="hh-error" role="alert"><CircleAlert size={15} aria-hidden />{label("clearError")}</div>}
        <footer>
          <button type="button" ref={back} data-testid="hook-clear-cancel" disabled={busy} className="hh-button"
            onClick={cancel}>{label("cancel")}</button>
          <button type="button" data-testid="hook-clear-confirm" disabled={busy} className="hh-button hh-critical"
            aria-disabled={checking || undefined}
            onClick={event => { if (event.detail < 2) void clear(); }}>
            {busy && <LoaderCircle size={14} className="hh-spin" aria-hidden />}
            {label(busy ? "clearing" : "clearAction")}
          </button>
        </footer>
      </Dialog.Content>
    </Dialog.Portal>
  </Dialog.Root>;
}

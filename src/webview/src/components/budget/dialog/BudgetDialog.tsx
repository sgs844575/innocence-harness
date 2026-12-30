import * as Dialog from "@radix-ui/react-dialog";
import { CircleAlert, CircleMinus, History, LoaderCircle, RefreshCw, RotateCcw, Wallet, X } from "lucide-react";
import { useLayoutEffect, useRef, type ReactNode } from "react";
import type { BudgetDialogProps } from "../contracts";
import { BudgetContents, BudgetError } from "./BudgetContents";
import { started } from "./BudgetSummary";
import { useBudgetEditor, type BudgetEditor } from "./useBudgetEditor";
import "./budgetDialog.css";

const headings = {
  session: "chatBudget", automation: "autoBudget", background: "shared", discard: "discardTitle",
  acknowledge: "ackTitle", reset: "resetTitle", remove: "turnOff", conflict: "staleTitle",
};
const icons = { budget: Wallet, discard: CircleAlert, acknowledge: CircleAlert, reset: RotateCcw, remove: CircleMinus, conflict: History };

function Footer({ editor }: { editor: BudgetEditor }) {
  const { page, busy, ready, label, mode, ask, leave, save, compare, confirm, retry } = editor;
  const { current: b, binding, dirty, outdated } = page;
  function button(id: string, text: string, click: () => void, cls: string, disabled = false, icon?: ReactNode) {
    const saving = busy && (id === "save" || id === "confirm");
    return <button type="button" className={cls} disabled={disabled || busy} data-testid={"budget-" + id}
      onClick={click} title={id === "reset" && dirty ? label("unsaved") : undefined}>
      {saving ? <LoaderCircle className="spinner" size={15} aria-hidden /> : icon}
      {label(saving ? "saving" : text)}
    </button>;
  }
  const cancel = button("cancel", mode.kind === "discard" ? "keep" : "cancel", leave, "secondary");
  if (mode.kind === "conflict") return <>
    {button("latest", "useLatest", () => confirm(), "secondary", !ready)}
    {button("keep", "staleKeep", () => confirm(true), "primary", !ready)}
  </>;
  if (mode.kind === "discard") return <>{cancel}{button("discard", "discard", () => confirm(), "critical")}</>;
  if (editor.invalid) return button("cancel", "close", leave, "secondary");
  if (mode.kind !== "budget") {
    const text = { acknowledge: "acknowledge", reset: "resetButton", remove: "removeButton" }[mode.kind];
    const disabled = !ready || mode.revision !== b?.revision || (mode.kind !== "remove" && !!b.pending);
    return <>{cancel}{button("confirm", text, () => confirm(), mode.kind === "remove" ? "critical" : "primary", disabled)}</>;
  }
  if (!b) return <>
    {button("cancel", "close", leave, "secondary")}
    {binding.phase === "failed" && binding.reason !== "missing" &&
      button("retry", "reload", retry, "primary", false, <RefreshCw size={15} aria-hidden />)}
  </>;
  return <>
    {started(b) && button("reset", "resetButton", () => ask("reset"), "flat", !!b.pending || dirty || outdated || !ready,
      <RotateCcw size={15} aria-hidden />)}
    <div className="grow" />
    {cancel}
    {outdated ? button("compare", "compare", compare, "primary", !ready) :
      button("save", "save", save, "primary", !ready || !dirty)}
  </>;
}

function BudgetWindow(props: BudgetDialogProps) {
  const editor = useBudgetEditor(props);
  const { mode, busy, label, subject, root, scroll, focusTarget, leave } = editor;
  const opener = useRef(document.activeElement);
  const title = label(headings[mode.kind === "budget" ? subject.target.kind : mode.kind]);
  const Icon = icons[mode.kind];

  useLayoutEffect(() => {
    const element = scroll.current;
    if (!element) return;
    const measure = () => { element.tabIndex = !busy && element.scrollHeight > element.clientHeight + 1 ? 0 : -1; };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    if (element.firstElementChild) observer.observe(element.firstElementChild);
    return () => observer.disconnect();
  });

  return <Dialog.Root open onOpenChange={next => { if (!next) leave(); }}>
    <Dialog.Portal>
      <Dialog.Overlay className="budget-backdrop" onMouseDown={e => e.preventDefault()} />
      <Dialog.Content ref={root} className={"budget-dialog dialog" + (mode.kind === "budget" ? " wide" : "")}
        data-budget-dialog="" data-testid="budget-dialog" data-mode={mode.kind} aria-modal="true" tabIndex={-1}
        aria-busy={busy} aria-describedby={undefined}
        onOpenAutoFocus={e => { e.preventDefault(); focusTarget(); }}
        onCloseAutoFocus={e => {
          e.preventDefault();
          const el = opener.current;
          if (document.activeElement !== document.body) return;
          if (el instanceof HTMLElement && el.isConnected && !el.matches(":disabled")) el.focus({ preventScroll: true });
          else props.onMissingOpener?.();
        }}
        onEscapeKeyDown={e => { if (busy || e.repeat || e.isComposing || e.keyCode === 229) e.preventDefault(); }}
        onInteractOutside={e => e.preventDefault()}
        onClickCapture={e => {
          if (e.detail > 1 && (e.target as Element).closest("button,summary")) { e.preventDefault(); e.stopPropagation(); }
        }}
        onKeyDownCapture={e => {
          if (busy && e.key === "Tab") { e.preventDefault(); root.current?.focus(); }
          if (e.repeat && (e.key === "Enter" || e.key === " ") && (e.target as Element).closest("button,summary"))
            e.preventDefault();
        }}
      >
        <div className="dialog-head">
          <Icon size={18} aria-hidden /><Dialog.Title>{title}</Dialog.Title><div className="grow" />
          <button type="button" className="icon" data-testid="budget-close" title={label("close")}
            aria-label={label("close")} onClick={leave} disabled={busy}><X size={16} aria-hidden /></button>
        </div>
        {(mode.kind !== "discard" || mode.drafts) && <div role="region" aria-label={title} className="panel-scroll scroll scrollbar-thin"
          ref={scroll} tabIndex={-1}>
          <fieldset disabled={busy}><BudgetContents editor={editor} /></fieldset>
        </div>}
        <BudgetError editor={editor} />
        <div className="dialog-foot"><Footer editor={editor} /></div>
      </Dialog.Content>
    </Dialog.Portal>
  </Dialog.Root>;
}

export function BudgetDialog(props: BudgetDialogProps) {
  const { target } = props.subject;
  return <BudgetWindow key={target.kind === "background" ? "background" : target.kind + ":" + target.id} {...props} />;
}

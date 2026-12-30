import { useLayoutEffect, useMemo, useRef, useSyncExternalStore } from "react";
import * as Dialog from "@radix-ui/react-dialog";
import { ChevronRight, CircleAlert, FileText, FolderOpen, LoaderCircle, TriangleAlert, X } from "lucide-react";
import type { WorkspaceInstructionsApi } from "../../../../../shared/workspaceInstructionsIpc";
import { caution, InstructionAppendPreview, risky } from "./InstructionAppendPreview";
import { canRecheck, createImportState, requiresRefresh, type ImportStore, type ImportView } from "./importState";
import type { DiskPreview, InstructionReader } from "./instructionState";
import type { Label } from "./instructionText";
import "./instructionImport.css";

interface Props {
  preview: DiskPreview;
  api: WorkspaceInstructionsApi;
  label: Label;
  onFinish: InstructionReader["finishImport"];
}

interface PickerProps {
  root: string;
  external: boolean;
  label: Label;
  store: ImportStore;
  view: ImportView;
}

function SourcePicker({ root, external, label, store, view }: PickerProps) {
  const locked = !!view.busy || requiresRefresh(view.error);
  return <>
    <p>{label("selectText")}</p>
    <div className="wi-picker-head"><b>{label("inRoot")}</b><code>{root}</code></div>
    {view.files && (view.files.files.length
      ? <ul className="wi-options" aria-label={label("inRoot")}>
        {view.files.files.map((source, index) => <li key={source.id}>
          <button type="button" className="wi-source" data-instruction-source={index + 1}
            disabled={locked} onClick={() => void store.choose(source)}>
            <FileText size={15} aria-hidden /><code>{source.name}</code><ChevronRight size={14} aria-hidden />
          </button>
        </li>)}
      </ul>
      : <p className="wi-hint">{label("noFiles")}</p>)}
    {view.files?.truncated && <p className="wi-hint wi-extra">{label("someFiles")}</p>}
    {external && <div className="wi-other">
      <button type="button" className="wi-secondary" data-testid="instructions-external"
        disabled={locked} onClick={() => void store.pick()}>
        <FolderOpen size={16} aria-hidden />{label("external")}
      </button>
      <p className="wi-hint wi-extra">{label("externalHint")}</p>
    </div>}
  </>;
}

export function InstructionImportDialog({ preview, api, label, onFinish }: Props) {
  const store = useMemo(() => createImportState(api, preview.previewId, onFinish), [api, preview.previewId, onFinish]);
  const view = useSyncExternalStore(store.subscribe, store.snapshot, store.snapshot);
  useLayoutEffect(() => store.connect(), [store]);
  const { source, proposal, busy, error, focus } = view;
  const root = useRef<HTMLDivElement>(null);
  const region = useRef<HTMLDivElement>(null);
  const cancel = useRef<HTMLButtonElement>(null);
  const retry = useRef<HTMLButtonElement>(null);
  const title = label(proposal ? "review" : "selectTitle");
  const warning = proposal && risky(proposal);
  const refresh = requiresRefresh(error);

  function setFocus() {
    if (busy) { root.current?.focus(); return; }
    if (focus === "retry" || focus === "recheck") { retry.current?.focus(); return; }
    if (focus === "source" || focus === "first" || focus === "external") {
      const index = source ? view.files?.files.indexOf(source) : undefined;
      const button = focus === "external"
        ? region.current?.querySelector<HTMLButtonElement>("[data-testid=instructions-external]")
        : region.current?.querySelectorAll<HTMLButtonElement>("[data-instruction-source]")[index ?? 0];
      if (button && !button.disabled) { button.focus(); return; }
    }
    cancel.current?.focus();
  }
  useLayoutEffect(() => {
    if (region.current) region.current.scrollTop = 0;
  }, [proposal]);
  useLayoutEffect(setFocus, [view]);

  return <Dialog.Root open onOpenChange={open => { if (!open) store.cancel(); }}>
    <Dialog.Portal>
      <Dialog.Overlay className="wi-shade" data-instruction-dialog=""
        onMouseDown={event => event.preventDefault()} onClick={event => {
          if (!proposal && event.detail < 2) store.cancel();
        }} />
      <Dialog.Content className="wi-dialog" data-testid="instructions-dialog" data-instruction-dialog=""
        tabIndex={-1} aria-busy={!!busy} ref={root} aria-describedby={undefined}
        onOpenAutoFocus={event => { event.preventDefault(); setFocus(); }}
        onCloseAutoFocus={event => event.preventDefault()}
        onInteractOutside={event => event.preventDefault()}
        onEscapeKeyDown={event => {
          if (busy || event.isComposing || event.repeat || event.keyCode === 229) event.preventDefault();
        }}
        onFocusCapture={event => { if (busy && event.target !== event.currentTarget) root.current?.focus(); }}
        onMouseDown={event => { if (busy || event.detail > 1 && event.target instanceof Element &&
          event.target.closest("button")) event.preventDefault(); }}
        onClickCapture={event => {
          if (event.detail > 1) { event.preventDefault(); event.stopPropagation(); }
        }}
        onKeyDownCapture={event => {
          if (busy && event.key === "Tab" || (event.key === "Enter" || event.key === " ") &&
              (event.repeat || event.nativeEvent.isComposing || event.keyCode === 229)) event.preventDefault();
        }}>
        <header>
          <Dialog.Title>{title}</Dialog.Title>
          <Dialog.Close type="button" aria-label={label("close")} className="wi-icon" disabled={!!busy}>
            <X size={16} aria-hidden />
          </Dialog.Close>
        </header>
        <div className="wi-scroll scrollbar-thin" ref={region} role="region" aria-label={title}
          tabIndex={busy ? undefined : 0}>
          {proposal ? <InstructionAppendPreview {...{ proposal, label }} /> :
            <SourcePicker {...{ store, view, label }} root={preview.report.root}
              external={typeof api.pickInstructionFile === "function"} />}
        </div>
        {proposal && warning && !error && <div className="wi-caution" role="status" data-tone="warn">
          <TriangleAlert size={15} aria-hidden /><span>{caution(proposal, label)}</span>
        </div>}
        {error && <div className="wi-problem scrollbar-thin" role="alert" data-tone="error"
          tabIndex={source && !proposal && source.name.length > 80 ? 0 : undefined}>
          <CircleAlert size={16} aria-hidden />
          <span>
            {!proposal && source && <><b>{label("invalidSource")}</b> · <code>{source.name}</code><br /></>}
            {label(error)}
          </span>
        </div>}
        <footer>
          {busy && <span className="wi-busy" role="status">
            <LoaderCircle size={15} className="wi-spin" aria-hidden />{label(busy)}
          </span>}
          {proposal && !busy && !refresh &&
            <button type="button" data-testid="instructions-another" onClick={store.another}>{label("other")}</button>}
          <span className="wi-spacer" />
          <button type="button" ref={cancel} className="wi-secondary" data-testid="instructions-cancel"
            disabled={!!busy} onClick={store.cancel}>{label("cancel")}</button>
          {proposal && !error && <button type="button" className="wi-primary" data-testid="instructions-confirm"
            disabled={!!busy} onClick={() => void store.confirm()}>
            {label(proposal.operation === "append" ? warning ? "checkAdd" : "commitAdd" : warning ? "checkCreate" : "commitCreate")}
          </button>}
          {proposal && canRecheck(error) && <button type="button" className="wi-secondary"
            data-testid="instructions-recheck" ref={retry} onClick={() => void store.recheck()}>{label("recheck")}</button>}
          {!proposal && !view.files && error && !refresh &&
            <button type="button" ref={retry} className="wi-secondary" onClick={store.reload}>{label("retry")}</button>}
        </footer>
      </Dialog.Content>
    </Dialog.Portal>
  </Dialog.Root>;
}

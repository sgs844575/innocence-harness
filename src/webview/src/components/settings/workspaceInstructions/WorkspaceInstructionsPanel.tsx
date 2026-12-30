import { useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import {
  CircleAlert, CircleCheck, CircleHelp, Clock3, FileInput, HardDrive, History, Lock,
  MessageCircle, MessageSquareText, RefreshCw, X,
} from "lucide-react";
import type {
  InstructionMode, WorkspaceInstructionProps,
} from "../../../../../shared/workspaceInstructionsIpc";
import { Select } from "../../ui/Select";
import { InstructionScope } from "./InstructionScope";
import { InstructionImportDialog } from "./InstructionImportDialog";
import { createInstructionReader, identity, writable, type InspectionView } from "./instructionState";
import { chatName, labels, leaf, shortIds, type Label } from "./instructionText";
import "./workspaceInstructions.css";

interface Props extends WorkspaceInstructionProps {
  t: (key: string) => string;
}

function Empty({ view, label, available, preview, reload }: {
  view: InspectionView; label: Label; available: boolean; preview: () => void; reload: () => void;
}) {
  const { phase, result, mode, sessions, selected } = view;
  const disk = mode === "preview";
  const state = result?.state;
  const [Icon, title, hint] = !available ? [Lock, "noBridge"] as const
    : phase === "loading" ? [Clock3, disk ? "loadingDisk" : "loadingHistory"] as const
    : phase === "failed" ? [CircleAlert, disk ? "badDisk" : "badHistory", "refreshHint"] as const
    : phase === "expired" ? [CircleAlert, "missingChat", "chooseOther"] as const
    : !sessions.length ? [MessageCircle, "noChats", "noChatsHint"] as const
    : !selected ? [MessageCircle, "chooseChat", "noSelectionHint"] as const
    : state === "unstarted" ? [Clock3, "unstarted", "startInfo"] as const
    : state === "unknown" ? [CircleHelp, "unknown", "unreliable"] as const
    : state === "disabled" ? [Lock, "disabled", "disabledInfo"] as const
    : [CircleAlert, "unavailable", "refreshHint"] as const;
  return <div className="wi-empty" role={phase === "failed" || state === "unavailable" ? "alert" : "status"}>
    <Icon size={24} aria-hidden />
    <strong>{label(title)}</strong>
    {hint && <span>{label(hint)}</span>}
    {available && (phase === "failed" || state === "unavailable" || phase === "expired") &&
      <button type="button" className="wi-secondary" onClick={reload}>{label("retry")}</button>}
    {!disk && (state === "unknown" || state === "unstarted") &&
      <button type="button" className="wi-secondary" onClick={preview}>
        <HardDrive size={15} aria-hidden />{label("seePreview")}
      </button>}
  </div>;
}

export function WorkspaceInstructionsPanel({ instructionsApi: api, instructionSessionId: initial = null, t }: Props) {
  const reader = useMemo(() => createInstructionReader(api, initial), [api, initial]);
  const view = useSyncExternalStore(reader.subscribe, reader.snapshot, reader.snapshot);
  const { mode, sessions, selected, current, phase, result, importing, saved } = view;
  const modeRef = useRef<InstructionMode>("actual");
  useLayoutEffect(() => reader.connect(modeRef.current), [reader]);
  const label = useMemo(() => labels(t), [t]);
  const id = useId();
  const hintId = id + "hint";
  const heading = t("settings.section.instructions");
  const buttons = useRef<(HTMLButtonElement | null)[]>([]);
  const refresh = useRef<HTMLButtonElement>(null);
  const importButton = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLElement>(null);
  const after = useRef<"import" | "refresh" | null>(null);
  const [choosing, setChoosing] = useState(false);
  const loading = phase === "loading";
  const disk = mode === "preview";
  const tabs = [["actual", "session", History], ["preview", "disk", HardDrive]] as const;
  const previous = useRef(view);

  useLayoutEffect(() => {
    const returning = previous.current.importing && !importing;
    previous.current = view;
    if (returning) after.current = "import";
    if (!after.current) return;
    if (loading) {
      if (returning || document.activeElement === document.body) panel.current?.focus({ preventScroll: true });
      return;
    }
    if (returning || document.activeElement === document.body || document.activeElement === panel.current) {
      if (after.current === "import" && importButton.current && !importButton.current.disabled) importButton.current.focus();
      else if (refresh.current && !refresh.current.disabled) refresh.current.focus();
      else (panel.current?.querySelector<HTMLButtonElement>("button:enabled") ?? buttons.current[Number(disk)])?.focus();
    }
    after.current = null;
  }, [view, importing, disk, loading]);

  function tab(next: InstructionMode) {
    if (importing) return;
    modeRef.current = next;
    after.current = null;
    reader.tab(next);
    buttons.current[Number(next === "preview")]?.focus();
  }
  function reload() {
    after.current = "refresh";
    panel.current?.focus({ preventScroll: true });
    reader.refresh();
  }

  const short = useMemo(() => shortIds(sessions), [sessions]);
  const options = useMemo(() => {
    const active = current && identity(current);
    return sessions.map(chat => {
      const value = identity(chat);
      const name = chatName(chat, short, label);
      const title = active === value ? name + " · " + label("current") : name;
      return { value, label: choosing ? title : name, title };
    });
  }, [sessions, current, choosing, label, short]);
  const prompt = label("pickChat");
  const notice = saved && <div role="status" className="wi-notice" data-tone="good">
    <CircleCheck size={16} aria-hidden />
    <span>{label(saved.operation === "append" ? "saved" : "created", { name: leaf(saved.destination) })}</span>
    <button type="button" className="wi-icon" aria-label={label("dismiss")} onClick={() => {
      after.current = "import"; reader.dismiss();
    }}><X size={15} aria-hidden /></button>
  </div>;

  return <div className="wi-panel" data-testid="instructions-panel">
    <h1>{heading}</h1>
    <div className="wi-tabs" role="tablist" aria-label={heading}>
      {tabs.map(([entry, key, Icon], index) =>
        <button type="button" role="tab" ref={node => { buttons.current[index] = node; }} key={entry}
          data-testid={"instructions-" + entry} id={id + entry} aria-controls={id}
          aria-selected={mode === entry} tabIndex={mode === entry ? 0 : -1}
          onClick={() => tab(entry)} onKeyDown={event => {
            if (event.nativeEvent.isComposing || event.altKey || event.ctrlKey || event.metaKey) return;
            if (!["Home", "End", "ArrowLeft", "ArrowRight"].includes(event.key)) return;
            event.preventDefault();
            tab(event.key === "Home" ? "actual" : event.key === "End" ? "preview" : tabs[1 - index][0]);
          }}>
          <Icon size={15} aria-hidden />{label(key)}
        </button>)}
    </div>
    <section ref={panel} role="tabpanel" tabIndex={-1} id={id} aria-labelledby={id + mode}>
      <div className="wi-bar">
        <div className="wi-picker" data-testid="instructions-picker">
          <Select fullWidth keyboardNavigation icon={<MessageSquareText size={15} aria-hidden />}
            options={options} value={selected ? identity(selected) : prompt} disabled={!sessions.length || importing}
            ariaLabel={selected ? prompt + " · " + chatName(selected, short, label) : prompt}
            onOpenChange={setChoosing} onChange={value => { after.current = null; reader.choose(value); }} />
        </div>
        <div className="wi-actions">
          <button type="button" ref={refresh} className="wi-icon wi-secondary" disabled={!selected || loading || importing}
            title={label("refresh")} aria-label={label("refresh")} data-testid="instructions-refresh" onClick={reload}>
            <RefreshCw size={15} aria-hidden className={loading ? "wi-spin" : ""} />
          </button>
          {disk && <button type="button" ref={importButton} className="wi-primary"
            data-instruction-action="" data-testid="instructions-import" disabled={!writable(view)}
            aria-describedby={result?.state === "preview" && result.blocked ? hintId : undefined}
            onClick={event => { if (event.detail < 2) reader.openImport(); }}
            onKeyDown={event => {
              if ((event.key === "Enter" || event.key === " ") && (event.repeat || event.nativeEvent.isComposing))
                event.preventDefault();
            }}>
            <FileInput size={15} aria-hidden />{label("import")}
          </button>}
        </div>
      </div>
      {view.refreshed && <span className="sr-only" role="status">{label(disk ? "reloaded" : "refreshed")}</span>}
      {result && "report" in result
        ? <InstructionScope view={result} {...{ label, hintId, notice }} />
        : <>{notice}<Empty available={!!api} {...{ view, label, reload }} preview={() => tab("preview")} /></>}
    </section>
    {importing && api && result?.state === "preview" && <InstructionImportDialog
      api={api} label={label} preview={result} onFinish={reader.finishImport} />}
  </div>;
}

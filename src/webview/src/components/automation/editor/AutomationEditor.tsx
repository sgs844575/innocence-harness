import { typedShortcut } from "../../../../../shared/shortcuts";
import { useShortcuts } from "../../../state/shortcuts";
import { ArrowLeft, CircleAlert, Eye, LoaderCircle, Sparkles } from "lucide-react";
import { useEffect } from "react";
import { Switch } from "../../ui/Switch";
import type { AutomationEditorProps } from "../contracts";
import { marker, Notice } from "./EditorControls";
import { EditorDialog } from "./EditorDialog";
import { EditorFields } from "./EditorFields";
import { EditorSteps } from "./EditorSteps";
import { useAutomationEditor, type Editor } from "./useAutomationEditor";
import "./automationEditor.css";

function EditorFooter({ editor }: { editor: Editor }) {
  const { label, busy, draft, change, issue, latest, submit, back } = editor;
  const refreshing = issue === "staleRead";
  return <footer className="ae-footer">
    <div className="ae-column">
      {issue === "changed" || refreshing ? <div className="ae-conflict" role="alert">
        <CircleAlert size={16} aria-hidden /><span>{label(issue)}</span>
        {latest && !refreshing
          ? <button type="button" className="ae-button ae-secondary" {...marker("compare")} disabled={!!busy}
              onClick={() => editor.open({ mode: "latest", item: latest }, "compare")}>{label("compare")}</button>
          : <button type="button" className="ae-button ae-secondary" {...marker("retry")} disabled={!!busy}
              onClick={() => void editor.refresh()}>{label("retry")}</button>}
      </div> : issue && issue !== "applied" && <Notice tone="error">{label(issue)}</Notice>}
      <div className="ae-bar">
        <div className="ae-flex">
          <Switch checked={draft.enabled} label={label("enabledLabel")} disabled={!!busy} onChange={enabled => change({ enabled })} />
          <span>{label(draft.enabled ? "enabled" : "disabled")}</span>
        </div>
        <button type="button" className="ae-button ae-ghost" {...marker("preview")} disabled={!!busy || editor.verification.phase !== "ready"}
          onClick={() => void submit(true)}><Eye size={15} aria-hidden />{label("preview")}</button>
        <button type="button" className="ae-button ae-secondary" {...marker("cancel")} disabled={!!busy} onClick={back}>
          {label("cancel")}
        </button>
        <button type="button" className="ae-button ae-primary" {...marker("save")} aria-busy={busy === "saving"}
          disabled={editor.saveBlocked} aria-disabled={editor.saveBlocked}
          onClick={() => void submit()}>
          {busy === "saving" && <LoaderCircle size={15} className="ae-spin" aria-hidden />}
          {label(busy === "saving" ? "saving" : "save")}
        </button>
      </div>
    </div>
  </footer>;
}

export function AutomationEditor(props: AutomationEditorProps): React.JSX.Element {
  const { command } = useShortcuts();
  const editor = useAutomationEditor(props);
  const { back, root, label, busy, modal, issue, submit, live } = editor;
  useEffect(() => {
    function shortcut(event: KeyboardEvent) {
      if (event.isComposing || event.keyCode === 229 || event.defaultPrevented || modal) return;
      if (event.target instanceof Element && event.target !== document.body && !root.current?.contains(event.target)) return;
      const save = typedShortcut(event, command) === "Mod+S" && !event.getModifierState?.("AltGraph");
      if (!save && event.key !== "Escape") return;
      if (root.current?.querySelector('[aria-expanded="true"]')) return;
      event.preventDefault();
      if (busy || event.repeat) return;
      if (save) void submit();
      else back();
    }
    document.addEventListener("keydown", shortcut);
    return () => document.removeEventListener("keydown", shortcut);
  }, [back, root, busy, modal, submit, command]);

  return <div className="automation-editor" data-testid="automation-editor" ref={root} tabIndex={-1}
    aria-busy={busy === "saving"}
    onClickCapture={event => {
      if (event.detail > 1 && event.target instanceof Element && event.target.closest("button")) {
        event.preventDefault();
        event.stopPropagation();
      }
    }}
    onKeyDownCapture={event => {
      if (event.repeat && (event.key === "Enter" || event.key === " ") && event.target instanceof Element && event.target.closest("button")) {
        event.preventDefault();
        event.stopPropagation();
      }
    }}
  >
    <header className="ae-header">
      <button type="button" className="ae-button ae-icon" {...marker("back")} disabled={!!busy} onClick={back}
        aria-label={label("toList")} title={label("toList")}><ArrowLeft size={16} aria-hidden /></button>
      <h1>{label(live ? "edit" : "new")}</h1>
      {live && <span title={live.name}>{live.name}</span>}
      {!live?.loop && <button type="button" className="ae-button ae-secondary" {...marker("generate")} disabled={!!busy}
        onClick={() => editor.open({ mode: "generate" }, "generate")}>
        <Sparkles size={15} aria-hidden />{label("generate")}
      </button>}
    </header>
    <div className="ae-scroll scrollbar-thin">
      <fieldset className="ae-column" disabled={!!busy}>
        {issue === "applied" && <Notice tone="done">{label("applied")}</Notice>}
        <EditorFields editor={editor} />
        <EditorSteps editor={editor} />
      </fieldset>
    </div>
    <EditorFooter editor={editor} />
    <EditorDialog editor={editor} />
  </div>;
}

import * as Dialog from "@radix-ui/react-dialog";
import { Eye, History, LoaderCircle, Sparkles, TriangleAlert, X } from "lucide-react";
import { useId, useLayoutEffect, useRef } from "react";
import type { AutomationDefinition, AutomationSaveRequest, AutomationTargetPreview } from "../../../../../shared/automationIpc";
import { useAutomationDestination } from "../useAutomationDestination";
import { AutomationDetails } from "./AutomationDetails";
import { marker, Notice } from "./EditorControls";
import { loopPace } from "./EditorFields";
import type { Editor } from "./useAutomationEditor";

const icons = { preview: Eye, latest: History, generate: Sparkles, candidate: Sparkles, discard: TriangleAlert, stop: TriangleAlert };
const headings = { preview: "previewTitle", latest: "latest", generate: "generate", candidate: "candidate", discard: "discardTitle", stop: "stopTitle" };
const cancel = { preview: "continueEdit", latest: "continueEdit", generate: "cancel", candidate: "regenerate", discard: "continueEdit", stop: "continueEdit" };
const confirm = { preview: "", latest: "reload", generate: "generate", candidate: "apply", discard: "discard", stop: "stopSave" };

function configuration(
  editor: Editor, data: AutomationDefinition | AutomationSaveRequest, verified?: AutomationTargetPreview,
): [string, string][] {
  const { sessions, label } = editor;
  const item = "target" in data ? editor.live : data;
  const target = "target" in data ? data.target : undefined;
  const sessionId = target ? target.kind === "choose" ? undefined : target.sessionId : item?.targetSessionId;
  const chat = sessions.targets.find(c => c.value === sessionId);
  const missing = item?.targetUnavailable && sessionId === item.targetSessionId;
  const name = sessionId ? !chat || missing ? label("unavailable") : chat.label :
    label(target?.kind === "independent" ? "newIndependent" : "perRun");
  const used = item?.runCount ?? 0;
  const quota = data.maxRuns == null ? label("count", { used }) + " · " + label("unlimited")
    : label("limited", { used, max: data.maxRuns });
  const fields: [string, string][] = [
    ["name", data.name], ["target", name],
  ];
  if (verified) {
    fields.push(["automation.list.workspace", verified.workspaceRoot]);
    if (verified.taskId) fields.push(["automation.list.taskRoute", verified.taskId + " / " + verified.routeId]);
  }
  fields.push(["limit", quota], ["enabledLabel", label(data.enabled ? "enabled" : "disabled")]);
  if (item?.loop) {
    fields.push(["loop", item.loop.loopFile]);
    if (item.loop.pacing) fields.push(["pace", loopPace(item.loop, label)]);
  }
  return fields;
}

function Contents({ editor }: { editor: Editor }) {
  const { label, t, modal, unsupported, generationError } = editor;
  const latest = modal?.mode === "latest" ? modal.item : undefined;
  const target = latest && !latest.targetUnavailable
    ? editor.sessions.targets.find(row => row.value === latest.targetSessionId) : undefined;
  const checked = useAutomationDestination(target);
  if (!modal) return null;
  switch (modal.mode) {
    case "generate": return <>
      <label htmlFor="automation-editor-request">{label("description")}</label>
      <textarea rows={4} className="ae-field" id="automation-editor-request" {...marker("request", generationError)}
        placeholder={label("describeHint")} value={editor.prompt} onChange={e => editor.describe(e.target.value)} />
      <Notice>{label("generateHint")}</Notice>
      {unsupported && <Notice tone="warning">{label("modelHint")}</Notice>}
    </>;
    case "candidate": return <>
      <Notice>{label("applyHint")}</Notice>
      <AutomationDetails t={t} candidate={modal.candidate} />
    </>;
    case "latest":
    case "preview": {
      const data = modal.mode === "latest" ? modal.item : modal.request;
      const verified = modal.mode === "latest" ? checked.destination : modal.request.expectedTarget;
      return <>
        <Notice>{label(modal.mode === "latest" ? "changed" : "previewHint")}</Notice>
        {checked.phase === "checking" && <p role="status">{t("automation.list.checkingDestination")}</p>}
        {checked.phase === "failed" && <div className="ae-retry">
          <Notice tone="error">{t("automation.list.destinationFailure")}</Notice>
          <button type="button" className="ae-button" onClick={event => {
            event.currentTarget.closest<HTMLElement>('[role="region"]')?.focus();
            checked.retry();
          }}>{label("retry")}</button>
        </div>}
        <AutomationDetails t={t} candidate={data.candidate} fields={configuration(editor, data, verified)} />
      </>;
    }
    case "discard": return <p>{label("discardHint")}</p>;
    case "stop": return <>
      <strong>{editor.live?.name}</strong>
      {editor.draft.enabled && <p>{label("changeHint")}</p>}
      <p>{label("stopHint")}</p>
    </>;
  }
}

export function EditorDialog({ editor }: { editor: Editor }) {
  const { label, modal, busy, generationError, unsupported, dismiss } = editor;
  const dialog = useRef<HTMLDivElement>(null);
  const details = useRef<HTMLDivElement>(null);
  const cancelButton = useRef<HTMLButtonElement>(null);
  const title = useId();
  const mode = modal?.mode;
  const locked = !!busy && busy !== "generating";
  const runId = modal?.mode === "stop" ? modal.runId : undefined;

  function focus() {
    if (locked) return dialog.current?.focus();
    if (busy === "generating") return cancelButton.current?.focus();
    if (mode === "generate") return dialog.current?.querySelector("textarea")?.focus();
    if (mode === "candidate") return details.current?.focus();
    cancelButton.current?.focus();
  }
  useLayoutEffect(() => {
    if (details.current) details.current.scrollTop = 0;
    focus();
  }, [busy, mode, runId]);

  if (!mode) return null;
  const Icon = icons[mode];
  const wide = mode === "preview" || mode === "latest" || mode === "candidate";
  const critical = mode === "latest" || mode === "discard" || mode === "stop";
  const editing = mode === "stop" && editor.draft.enabled;

  return <Dialog.Root open onOpenChange={next => { if (!next) dismiss(); }}>
    <Dialog.Portal>
      <Dialog.Overlay className="ae-backdrop" onMouseDown={event => { if (busy) event.preventDefault(); }} />
      <Dialog.Content
        ref={dialog} className={"ae-dialog" + (wide ? " ae-wide" : "")} tabIndex={-1}
        data-testid="automation-editor-dialog" data-mode={mode} aria-modal="true" aria-busy={!!busy}
        aria-describedby={undefined}
        onOpenAutoFocus={e => { e.preventDefault(); focus(); }}
        onCloseAutoFocus={e => e.preventDefault()}
        onEscapeKeyDown={e => { if (locked || e.isComposing || e.keyCode === 229) e.preventDefault(); }}
        onInteractOutside={e => { if (busy) e.preventDefault(); }}
        onKeyDown={e => {
          if (locked && e.key === "Tab") { e.preventDefault(); dialog.current?.focus(); }
        }}
      >
        <header>
          <Icon size={18} aria-hidden />
          <Dialog.Title><span id={title}>{label(editing ? "changeRunning" : headings[mode])}</span></Dialog.Title>
          <Dialog.Close type="button" className="ae-button ae-icon" disabled={locked} aria-label={label("close")} title={label("close")}>
            <X size={16} aria-hidden />
          </Dialog.Close>
        </header>
        <div ref={details} className="ae-dialog-body scrollbar-thin" role="region" aria-labelledby={title} tabIndex={busy ? -1 : 0}>
          <fieldset disabled={!!busy}><Contents editor={editor} /></fieldset>
        </div>
        {mode === "generate" && generationError &&
          <div className="ae-dialog-error" id="automation-error-request"><Notice tone="error">{label(generationError)}</Notice></div>}
        <footer>
          <button type="button" className="ae-button ae-secondary" disabled={locked} ref={cancelButton}
            onClick={() => mode === "candidate" ? editor.open({ mode: "generate" }, "generate") : dismiss()}>
            {label(cancel[mode])}
          </button>
          {confirm[mode] && <button type="button" className={"ae-button " + (critical ? "ae-critical" : "ae-primary")}
            disabled={!!busy || (mode === "generate" && unsupported)} aria-busy={!!busy} onClick={editor.confirm}>
            {busy && <LoaderCircle size={15} className="ae-spin" aria-hidden />}
            {label(busy === "checking" ? "checkingVersion" : busy || (editing ? "changeSave" : confirm[mode]))}
          </button>}
        </footer>
      </Dialog.Content>
    </Dialog.Portal>
  </Dialog.Root>;
}

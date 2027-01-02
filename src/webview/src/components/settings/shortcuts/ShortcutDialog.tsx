import * as Dialog from "@radix-ui/react-dialog";
import { ArrowRight, CircleAlert, CircleCheck, Info, Keyboard, X } from "lucide-react";
import { useId, useLayoutEffect, useRef, useState, type KeyboardEvent } from "react";
import {
  defaultKeys, shortcutIssue, shortcutLabel, typedShortcut, type ShortcutAction,
} from "../../../../../shared/shortcuts";
import { useShortcuts } from "../../../state/shortcuts";
import { ShortcutKeycaps, shortcutIcons, type ShortcutText } from "./ShortcutKeycaps";

export type ShortcutNotice = "canceled" | "restoreOK" | { kind: "saved" | "singleDefault"; action: ShortcutAction };
interface Props {
  action: ShortcutAction | "reset";
  changes: ShortcutAction[];
  label: ShortcutText;
  finish(notice: ShortcutNotice): void;
  returnFocus(): void;
}
interface Candidate { binding: string; restore: boolean }

export function ShortcutDialog({ action, changes, label, finish, returnFocus }: Props) {
  const { keys, command, save, ready } = useShortcuts();
  const [candidate, setCandidate] = useState<Candidate | null>(null);
  const [failed, setFailed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [overflow, setOverflow] = useState(false);
  const submitting = useRef(false);
  const root = useRef<HTMLDivElement>(null);
  const body = useRef<HTMLDivElement>(null);
  const recorder = useRef<HTMLDivElement>(null);
  const cancel = useRef<HTMLButtonElement>(null);
  const submit = useRef<HTMLButtonElement>(null);
  const beforeTab = useRef<{ candidate: Candidate | null; failed: boolean } | null>(null);
  const id = useId();
  const reset = action === "reset";
  const issue = !reset && candidate ? shortcutIssue(action, candidate.binding, keys, command) : null;
  const canSave = ready && (reset ? changes.length > 0 : !!candidate && !issue);
  const title = label(reset ? "restoreAsk" : "record");
  const Icon = reset ? null : shortcutIcons[action];
  const hint = failed ? "saveFail" : issue?.kind ?? (
    !candidate ? command ? "captureHelpMac" : "captureHelp" :
      candidate.restore ? candidate.binding ? "resetCandidate" : "resetNone" : "free"
  );
  const tone = failed ? "error" : issue ? issue.kind === "same" || issue.kind === "modOnly" ? "warning" : "error" :
    candidate ? "ok" : "normal";
  const HintIcon = tone === "error" ? CircleAlert : tone === "ok" ? CircleCheck : Info;
  const message = label(hint)
    .replace("{name}", issue?.other ? label(issue.other) : "")
    .replace("{key}", shortcutLabel("Mod", command)).replace("{alt}", shortcutLabel("Alt", command));
  const badge = (value: string, large = false) => <ShortcutKeycaps value={value} command={command} label={label} large={large} />;

  useLayoutEffect(() => {
    if (busy) root.current?.focus();
    else if (failed) {
      submit.current?.focus();
      body.current?.querySelector('[role="alert"]')?.scrollIntoView?.({ block: "nearest" });
    }
  }, [busy, failed]);
  useLayoutEffect(() => {
    const area = body.current;
    if (!area) return;
    const measure = () => setOverflow(area.scrollHeight > area.clientHeight);
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(area);
    return () => observer.disconnect();
  }, [message, failed, title]);

  function record(event: KeyboardEvent<HTMLDivElement>) {
    if (submitting.current || event.nativeEvent.isComposing || event.keyCode === 229 ||
        event.key === "AltGraph" || event.getModifierState("AltGraph") || event.key === "Escape") return;
    if (event.key === "Tab") {
      // 反向遍历的 Shift 按下时还不知道后续是 Tab，保留此前候选与失败状态。
      if (event.shiftKey && beforeTab.current) {
        setCandidate(beforeTab.current.candidate);
        setFailed(beforeTab.current.failed);
        beforeTab.current = null;
      }
      return;
    }
    event.preventDefault();
    if (event.repeat) return;
    beforeTab.current = event.key === "Shift" && !event.ctrlKey && !event.metaKey && !event.altKey ? { candidate, failed } : null;
    setCandidate({ binding: typedShortcut(event, command), restore: false });
    setFailed(false);
  }

  async function apply() {
    if (submitting.current || !canSave) return;
    submitting.current = true;
    setBusy(true);
    setFailed(false);
    try {
      await save(reset ? { ...defaultKeys } : { ...keys, [action]: candidate!.binding });
      finish(reset ? "restoreOK" : { action, kind: candidate?.restore ? "singleDefault" : "saved" });
    } catch {
      submitting.current = false;
      setBusy(false);
      setFailed(true);
    }
  }

  const dismiss = () => { if (!submitting.current) finish("canceled"); };
  return <Dialog.Root open onOpenChange={open => { if (!open) dismiss(); }}>
    <Dialog.Portal>
      <Dialog.Overlay className="shortcut-overlay" />
      <Dialog.Content ref={root} className="shortcut-dialog" data-shortcut-dialog={reset ? "reset" : "record"}
        aria-busy={busy} aria-modal aria-describedby={undefined} tabIndex={-1}
        onOpenAutoFocus={event => { event.preventDefault(); (reset ? cancel : recorder).current?.focus(); }}
        onCloseAutoFocus={event => { event.preventDefault(); returnFocus(); }}
        onInteractOutside={event => event.preventDefault()}
        onEscapeKeyDown={event => {
          if (submitting.current || event.isComposing || event.keyCode === 229 || event.repeat) event.preventDefault();
        }}
        onKeyDown={event => {
          event.stopPropagation();
          if (event.nativeEvent.isComposing || event.keyCode === 229) return;
          if (submitting.current || event.ctrlKey || event.metaKey || event.altKey ||
              (event.repeat && (event.key === "Enter" || event.key === " "))) event.preventDefault();
        }}
        onClickCapture={event => { if (event.detail > 1) { event.preventDefault(); event.stopPropagation(); } }}
        onMouseDown={event => { if (busy) event.preventDefault(); }}>
        <header>
          <Dialog.Title>{title}</Dialog.Title>
          <button type="button" aria-label={label("close")} disabled={busy} onClick={dismiss}><X size={16} aria-hidden /></button>
        </header>
        <div className="shortcut-body scrollbar-thin" role="region" aria-label={title} tabIndex={overflow && !busy ? 0 : -1} ref={body}>
          {reset ? <>
            <p>{label("restoreHint")}</p>
            <ul>{changes.map(name => <li key={name}>
              <strong>{label(name)}</strong>
              <div className="shortcut-delta">{badge(keys[name])}<ArrowRight size={15} aria-hidden />{badge(defaultKeys[name])}</div>
            </li>)}</ul>
            {failed && <div className="shortcut-hint" data-tone="error" role="alert">
              <CircleAlert size={15} aria-hidden />{label("restoreFailed")}
            </div>}
          </> : <>
            <div className="shortcut-action">{Icon && <Icon size={18} aria-hidden />}<strong>{label(action)}</strong></div>
            <div className="shortcut-current"><span>{label("current")}</span>{badge(keys[action])}</div>
            <p className="shortcut-label" id={id}>{label("next")}</p>
            <div ref={recorder} role="group" tabIndex={busy ? -1 : 0} className="shortcut-capture"
              aria-labelledby={id} aria-describedby={`${id}-hint ${id}-help`} onKeyDown={record}
              onKeyUp={event => { if (event.key === "Shift") beforeTab.current = null; }}>
              {candidate ? badge(candidate.binding, true) : <><Keyboard size={22} aria-hidden />{label("capture")}</>}
            </div>
            <div className="shortcut-hint" data-tone={tone} role={tone === "error" ? "alert" : "status"} id={id + "-hint"}>
              <HintIcon size={15} aria-hidden /><span>{message}</span>
            </div>
            <p className="shortcut-help" id={id + "-help"}>{label("captureFoot")}</p>
          </>}
        </div>
        <footer>
          {!reset && changes.includes(action) && <button type="button" className="shortcut-default"
            disabled={busy || candidate?.restore} onClick={() => {
              beforeTab.current = null;
              setCandidate({ binding: defaultKeys[action], restore: true });
              setFailed(false);
              recorder.current?.focus();
            }}>{label("restore")}</button>}
          <button type="button" ref={cancel} className="shortcut-secondary" disabled={busy} onClick={dismiss}>{label("cancel")}</button>
          <button type="button" ref={submit} className="shortcut-primary" disabled={busy || !canSave} onClick={() => void apply()}>
            {label(busy ? reset ? "restoring" : "saving" : failed ? "retry" : reset ? "acceptRestore" : "save")}
          </button>
        </footer>
      </Dialog.Content>
    </Dialog.Portal>
  </Dialog.Root>;
}

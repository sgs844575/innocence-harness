import { CircleAlert, CircleCheck, Info, Lock, RotateCcw, X } from "lucide-react";
import { useLayoutEffect, useRef, useState } from "react";
import { defaultKeys, shortcutActions, type ShortcutAction } from "../../../../../shared/shortcuts";
import { useShortcuts } from "../../../state/shortcuts";
import { ShortcutDialog, type ShortcutNotice } from "./ShortcutDialog";
import { ShortcutKeycaps, shortcutIcons, type ShortcutText } from "./ShortcutKeycaps";
import "./shortcuts.css";

const groups = [
  { title: "usual", actions: ["newTask", "search", "openFolder"] },
  { title: "inChat", actions: ["terminal", "branch", "pending"] },
] as const;
const help = {
  newTask: "newHelp", search: "searchHelp", openFolder: "openHelp",
  terminal: "terminalHelp", branch: "branchHelp", pending: "pendingHelp",
};

export function KeyboardShortcutsPanel({ t }: { t: ShortcutText }) {
  const { keys, command, ready, failed, retry } = useShortcuts();
  const [editing, edit] = useState<ShortcutAction | "reset">();
  const [notice, setNotice] = useState<ShortcutNotice>();
  const first = useRef<HTMLButtonElement>(null);
  const retrying = useRef(false);
  const retryButton = useRef<HTMLButtonElement>(null);
  const loading = useRef<HTMLSpanElement>(null);
  const opener = useRef<HTMLButtonElement | null>(null);
  const label = (key: string) => t("shortcuts." + key);
  const changes = shortcutActions.filter(action => keys[action] !== defaultKeys[action]);
  const open = (action: ShortcutAction | "reset", button: HTMLButtonElement) => {
    opener.current = button;
    setNotice(undefined);
    edit(action);
  };
  const NoticeIcon = notice === "canceled" ? Info : CircleCheck;
  useLayoutEffect(() => {
    if (!retrying.current || !ready && !failed) return;
    retrying.current = false;
    if (document.activeElement === document.body || document.activeElement === loading.current) {
      (ready ? first : retryButton).current?.focus();
    }
  }, [ready, failed]);
  return <div className="shortcuts-page" data-testid="shortcuts-panel">
    <header>
      <h1>{t("settings.section.shortcuts")}</h1>
      <button type="button" aria-haspopup="dialog" className="shortcut-secondary" disabled={!ready || !changes.length}
        onClick={event => open("reset", event.currentTarget)}>
        <RotateCcw size={15} aria-hidden />{label("restoreAll")}
      </button>
    </header>
    <p className="shortcuts-subtitle">{label("contextHint")}</p>
    {notice && <div role="status" className="shortcut-notice" data-success={notice !== "canceled"}>
      <NoticeIcon size={16} aria-hidden />
      <span>{typeof notice === "string" ? label(notice) : label(notice.kind).replace("{name}", label(notice.action))}</span>
      <button type="button" aria-label={label("close")} onClick={() => { setNotice(undefined); first.current?.focus(); }}>
        <X size={16} aria-hidden />
      </button>
    </div>}
    {!ready && <div className="shortcut-notice">
      {failed && <CircleAlert size={16} aria-hidden />}
      <span ref={loading} role={failed ? "alert" : "status"} tabIndex={-1}>{label(failed ? "readFailed" : "loading")}</span>
      {failed && <button type="button" ref={retryButton} className="shortcut-secondary" onClick={() => {
        loading.current?.focus();
        retrying.current = true;
        retry();
      }}>{label("retry")}</button>}
    </div>}
    {ready && groups.map(group => <section key={group.title}>
      <h2>{label(group.title)}</h2>
      <ul aria-label={label(group.title)} className="shortcut-bindings">
        {group.actions.map(action => {
          const Icon = shortcutIcons[action];
          return <li key={action} data-action={action}>
            <Icon size={18} className="shortcut-symbol" aria-hidden />
            <div className="shortcut-entry">
              <strong>{label(action)}</strong>
              <p>{label(help[action])}</p>
            </div>
            <div className="shortcut-binding"><ShortcutKeycaps value={keys[action]} command={command} label={label} /></div>
            {action === "openFolder" ?
              <span className="shortcut-fixed" title={label("fixedHint")}><Lock size={13} aria-hidden />{label("fixed")}</span> :
              <button type="button" ref={action === "newTask" ? first : undefined} className="shortcut-secondary" disabled={!ready}
                aria-label={label("editName").replace("{name}", label(action))} aria-haspopup="dialog"
                onClick={event => { if (event.detail < 2) open(action, event.currentTarget); }}>{label("edit")}</button>}
          </li>;
        })}
      </ul>
    </section>)}
    {editing && <ShortcutDialog action={editing} label={label} changes={changes}
      finish={result => { setNotice(result); edit(undefined); }}
      returnFocus={() => {
        const target = opener.current?.isConnected && !opener.current.disabled ? opener.current : first.current;
        target?.focus({ preventScroll: true });
        target?.scrollIntoView?.({ block: "nearest" });
      }} />}
  </div>;
}

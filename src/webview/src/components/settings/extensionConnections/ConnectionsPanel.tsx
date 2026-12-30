import { useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { Cable, CircleAlert, Inbox, Info, LoaderCircle, MessageSquareText, RefreshCw } from "lucide-react";
import type { ConnectionPanelProps, ConnectionRow } from "../../../../../shared/extensionConnectionsIpc";
import { Select } from "../../ui/Select";
import { ConnectionService } from "./ConnectionService";
import { identity, type ConnectionStateStore, type ConnectionView, type ShowConfig } from "./connectionState";
import { clock, sessionName, type Label } from "./connectionText";

interface Props extends Pick<ConnectionPanelProps, "onConnectionRequest"> {
  current: string | null;
  store: ConnectionStateStore;
  showConfig: ShowConfig;
  label: Label;
}

function useCountdown(rows: ConnectionRow[]) {
  const [now, setNow] = useState(Date.now);
  useLayoutEffect(() => {
    const due = rows.reduce((last, row) =>
      row.state === "backoff" && row.nextRetryAt ? Math.max(last, row.nextRetryAt) : last, 0);
    if (!due) return;
    const start = Date.now();
    setNow(start);
    if (due <= start) return;
    const timer = window.setInterval(() => {
      const time = Date.now();
      setNow(time);
      if (time >= due) window.clearInterval(timer);
    }, 1000);
    return () => window.clearInterval(timer);
  }, [rows]);
  return now;
}

function Empty({ view, label, reload, lost }: { view: ConnectionView; label: Label; reload: () => void; lost: boolean }) {
  const { phase, data: { expired, sessions, selected } } = view;
  const failed = phase === "failed";
  const [Icon, title, hint] = phase === "loading" ? [LoaderCircle, "reading"] as const
    : failed ? [CircleAlert, "failedRead", "failedHint"] as const
    : expired || lost ? [CircleAlert, "missingTitle", "chooseOther"] as const
    : selected ? [Cable, "emptyTitle", "emptyHint"] as const
    : sessions.length ? [MessageSquareText, "chooseChat"] as const
    : [Inbox, "noChoices", "emptyChats"] as const;
  return <div className="ec-empty" role={failed ? "alert" : "status"}>
    <Icon size={24} aria-hidden className={phase === "loading" ? "ec-spin" : ""} />
    <strong>{label(title)}</strong>
    {hint && <span>{label(hint)}</span>}
    {failed && <button type="button" className="ec-secondary" onClick={reload}>{label("retry")}</button>}
  </div>;
}

function reveal(button: HTMLButtonElement) {
  const scroll = button.closest<HTMLElement>(".scrollbar-thin");
  if (!scroll || !button.parentElement) return;
  const bounds = scroll.getBoundingClientRect();
  const bottom = button.parentElement.getBoundingClientRect().bottom;
  const top = button.getBoundingClientRect().top;
  scroll.scrollTop += Math.min(Math.max(0, bottom - bounds.bottom + 12), Math.max(0, top - bounds.top - 12));
}

export function ConnectionsPanel({ current, store, showConfig, onConnectionRequest, label }: Props) {
  const view = useSyncExternalStore(store.subscribe, store.snapshot, store.snapshot);
  useLayoutEffect(() => store.connect(), [store]);
  const { phase, data: { selected, rows, sessions }, expanded, notice, error, checking } = view;
  const refresh = useRef<HTMLButtonElement>(null);
  const root = useRef<HTMLDivElement>(null);
  const picker = useRef<HTMLDivElement>(null);
  const [choosing, setChoosing] = useState(false);
  const [lost, setLost] = useState(false);
  const prior = useRef({ current, store, data: view.data });
  const focus = useRef<{ element: HTMLElement; row?: string } | null>(null);
  const restore = useRef(false);
  const opened = useRef(view.expanded);
  const focusAtOpen = useRef(document.activeElement);
  const lang = label("locale");
  const format = useMemo(() => clock(lang), [lang]);
  const now = useCountdown(rows);

  function rowButton(id: string) {
    const buttons = root.current?.querySelectorAll<HTMLButtonElement>("button[data-connection-id]");
    return Array.from(buttons ?? []).find(node => node.dataset.connectionId === id);
  }
  useLayoutEffect(() => {
    const before = prior.current;
    prior.current = { current, store, data: view.data };
    if (before.store !== store) {
      opened.current = undefined;
      setLost(!current && !!before.current && (before.data.expired || before.data.selected?.sessionId === before.current));
    }
    if (phase === "loading") return;
    const previous = opened.current;
    opened.current = expanded;
    const last = focus.current;
    if (restore.current || last && (!last.element.isConnected || last.element.matches(":disabled"))) {
      restore.current = false;
      focus.current = null;
      if (document.activeElement === document.body || document.activeElement === root.current) {
        const related = last?.row && rowButton(last.row);
        if (related) related.focus();
        else if (!refresh.current?.disabled) refresh.current?.focus();
        else (root.current?.querySelector<HTMLButtonElement>("button:not(:disabled)") ?? root.current)?.focus();
      }
    }
    if (expanded && expanded !== previous) {
      const button = rowButton(expanded);
      if (!button) return;
      if (view.locate && (document.activeElement === document.body || document.activeElement === focusAtOpen.current)) {
        button.focus();
      }
      reveal(button);
    }
  }, [phase, expanded, view, current, store]);

  const duplicates = useMemo(() => {
    const seen = new Set<string>(), repeated = new Set<string>();
    for (const row of rows) {
      if (seen.has(row.name)) repeated.add(row.name);
      seen.add(row.name);
    }
    return repeated;
  }, [rows]);

  const options = useMemo(() => sessions.map(chat => {
    const name = sessionName(chat, sessions, label);
    const current = view.current && identity(view.current) === identity(chat);
    const text = current ? name + " · " + label("current") : name;
    return { value: identity(chat), label: choosing ? text : name, title: text };
  }), [sessions, view.current, label, choosing]);
  const prompt = label("pickChat");
  function reload() {
    if (checking) return;
    restore.current = true;
    store.refresh();
  }

  return <div className="ec-panel" ref={root} data-testid="connections-panel" tabIndex={-1}
    onFocusCapture={event => {
      if (!event.currentTarget.contains(event.target)) return;
      const row = event.target.closest("[data-connection-state]")?.querySelector<HTMLButtonElement>("[data-connection-id]");
      focus.current = { element: event.target, row: row?.dataset.connectionId };
    }}
    onKeyDown={event => {
      if (event.defaultPrevented || event.nativeEvent.isComposing || !event.currentTarget.contains(event.target as Node)) return;
      if (event.repeat && (event.key === "Enter" || event.key === " ")) event.preventDefault();
      if (event.key !== "Escape" || event.repeat || !expanded ||
        picker.current?.querySelector("[aria-expanded=true]")) return;
      event.preventDefault();
      rowButton(expanded)?.focus();
      store.toggle(expanded);
    }}>
    <div className="ec-bar">
      <div className="ec-picker" ref={picker} data-testid="connections-picker">
        <Select fullWidth keyboardNavigation icon={<MessageSquareText size={15} aria-hidden />}
          ariaLabel={selected ? prompt + " · " + sessionName(selected, sessions, label) : prompt}
          value={selected ? identity(selected) : prompt}
          options={options} disabled={!sessions.length} onOpenChange={setChoosing}
          onChange={value => {
            const chat = sessions.find(item => identity(item) === value);
            if (chat) { restore.current = false; opened.current = undefined; setLost(false); store.choose(chat); }
          }} />
      </div>
      <button type="button" className="ec-secondary" data-testid="connections-refresh"
        ref={refresh} disabled={!selected || phase === "loading"} aria-label={label("readStatus")}
        aria-disabled={checking || !selected || phase === "loading" || undefined} onClick={reload}>
        <RefreshCw size={15} aria-hidden />{label("refresh")}
      </button>
    </div>
    {notice && <div className="ec-notice" role="status"><Info size={15} aria-hidden />{label(notice)}</div>}
    {error && <div className="ec-notice" role="alert"><CircleAlert size={15} aria-hidden />{label(error)}</div>}
    {phase === "ready" && selected && rows.length > 0 ? <>
      <div className="ec-heading">
        <h2>{label("services")} <span>{rows.length}</span></h2>
        <span>{label("status")}</span><span>{label("available")}</span><span>{label("changed")}</span>
      </div>
      <ul className="ec-records" aria-label={label("services")}>
        {rows.map(row => <ConnectionService key={row.connectionId} session={selected} row={row}
          distinguish={duplicates.has(row.name)}
          expanded={expanded === row.connectionId} checking={!!checking} store={store}
          {...{ label, now, format, showConfig, onConnectionRequest }} />)}
      </ul>
    </> : <Empty {...{ view, label, reload, lost }} />}
  </div>;
}

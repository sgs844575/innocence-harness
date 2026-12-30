import { useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { CircleAlert, Clock3, History, Inbox, Info, LoaderCircle, MessageSquareText, RefreshCw, Trash2 } from "lucide-react";
import type { HookHistorySession } from "../../../../../shared/hookHistoryIpc";
import { Select } from "../../ui/Select";
import { ClearHookDialog } from "./ClearHookDialog";
import { HookRunRows } from "./HookRunRows";
import { finishedTokens, identity, type HistoryState, type HistoryView } from "./historyState";

type Label = (key: string) => string;

function chatName(chat: HookHistorySession, sessions: HookHistorySession[], label: Label) {
  const { sessionId, project, title } = chat;
  let length = 4;
  while (length < sessionId.length && sessions.some(other =>
    other.sessionId !== sessionId && other.sessionId.slice(-length) === sessionId.slice(-length))) length++;
  return [project || label("unknownProject"), sessionId.slice(-length), title].join(" · ");
}

interface Props {
  store: HistoryState;
  current: string | null;
  label: Label;
}

export function HookHistoryPanel({ store, current, label }: Props) {
  const view = useSyncExternalStore(store.subscribe, store.snapshot, store.snapshot);
  useLayoutEffect(() => store.connect(), [store]);
  const { data, phase, notice, confirm } = view;
  const { selected, sessions, rows } = data;
  const clear = useRef<HTMLButtonElement>(null);
  const refresh = useRef<HTMLButtonElement>(null);
  const picker = useRef<HTMLDivElement>(null);
  const root = useRef<HTMLDivElement>(null);
  const previous = useRef(view);
  const lastCurrent = useRef(current);
  const [lostCurrent, setLostCurrent] = useState(false);
  const [switched, setSwitched] = useState(false);
  const restoring = useRef(false);
  useLayoutEffect(() => {
    const before = previous.current;
    previous.current = view;
    if (lastCurrent.current !== current) {
      setLostCurrent(!current && lastCurrent.current === before.data.selected?.sessionId);
      setSwitched(!!before.confirm && !before.confirm.busy);
      lastCurrent.current = current;
    }
    if (before.confirm && !confirm || restoring.current && phase !== "loading") {
      if (before.confirm || document.activeElement === document.body || document.activeElement === root.current) {
        if (before.confirm && !clear.current?.disabled) clear.current?.focus();
        else if (!refresh.current?.disabled) refresh.current?.focus();
        else (picker.current?.querySelector<HTMLButtonElement>("button:not(:disabled)") ?? root.current)?.focus();
      }
      restoring.current = phase === "loading";
    }
  }, [view, confirm, phase, current]);

  const options = sessions.map(chat => {
    let text = chatName(chat, sessions, label);
    if (store.isCurrent(chat)) text += " · " + label("current");
    return { value: identity(chat), label: text, title: text };
  });
  const name = selected && chatName(selected, sessions, label);
  const prompt = label("pickChat");
  const busy = !!confirm?.busy;
  const tokens = finishedTokens(rows);
  function reload() {
    restoring.current = true;
    setSwitched(false);
    store.refresh();
  }
  return <div ref={root} tabIndex={-1} className="hook-history" data-testid="hook-history">
    <div className="hh-bar">
      <div className="hh-picker" ref={picker} data-testid="hook-history-picker">
        <Select fullWidth keyboardNavigation icon={<MessageSquareText size={15} />}
          ariaLabel={name ? prompt + " · " + name : prompt} value={selected ? identity(selected) : prompt}
          options={options} disabled={!options.length || busy}
          onChange={value => {
            const chat = sessions.find(item => identity(item) === value);
            if (!chat) return;
            restoring.current = false;
            setSwitched(false);
            setLostCurrent(false);
            store.choose(chat);
          }} />
      </div>
      <div className="hh-actions">
        <button className="hh-button hh-icon" type="button" data-testid="hook-history-refresh" ref={refresh}
          title={label("refresh")} aria-label={label("refresh")} disabled={phase === "loading" || busy}
          onClick={reload}><RefreshCw size={15} aria-hidden /></button>
        <button className="hh-button" type="button" ref={clear} data-testid="hook-history-clear" data-hook-clear-action=""
          disabled={busy || phase !== "ready" || !selected || !tokens.length}
          aria-disabled={view.checking || undefined}
          onClick={event => { if (event.detail < 2) store.ask(); }}>
          <Trash2 size={15} aria-hidden />{label("clear")}
        </button>
      </div>
    </div>
    <div className="hh-retention"><Clock3 size={14} aria-hidden /><span>{label("retention")}</span></div>
    {switched && <div className="hh-notice" role="status"><Info size={14} aria-hidden />{label("switchGone")}</div>}
    {notice && <div className="hh-notice" role="status">
      <Info size={14} aria-hidden />{label(notice.key).replace("{n}", String(notice.n ?? ""))}
    </div>}
    {selected && <HookRunRows key={identity(selected)} label={label} rows={rows} loading={phase === "loading"} />}
    {(!selected || !rows.length || phase !== "ready") &&
      <HistoryEmpty view={view} label={label} retry={reload} lost={lostCurrent} />}
    {confirm && <ClearHookDialog confirm={confirm} name={chatName(confirm.session, sessions, label)}
      tokens={tokens} label={label} checking={view.checking} clear={store.clear} cancel={store.cancel} />}
  </div>;
}

function HistoryEmpty({ view, label, retry, lost }: { view: HistoryView; label: Label; retry: () => void; lost: boolean }) {
  const { phase, data: { sessions, selected, expired } } = view;
  const failed = phase === "failed";
  const [Icon, title, hint] = phase === "loading" ? [LoaderCircle, "reading"] as const
    : failed ? [CircleAlert, "failedRead"] as const
    : expired || lost ? [CircleAlert, "missingTitle", sessions.length ? "chooseOther" : "onlyCurrent"] as const
    : selected ? [Inbox, "noneYet", "noneYetHint"] as const
    : sessions.length ? [MessageSquareText, "chooseChat"] as const
    : [History, "noChoices", "onlyCurrent"] as const;
  return <div className="hh-empty" role={failed ? "alert" : "status"}>
    <Icon className={phase === "loading" ? "hh-spin" : ""} size={24} aria-hidden />
    <strong>{label(title)}</strong>
    {hint && <span>{label(hint)}</span>}
    {failed && <button type="button" className="hh-button" onClick={retry}>{label("retry")}</button>}
  </div>;
}

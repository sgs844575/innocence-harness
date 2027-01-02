import { useId } from "react";
import {
  ArrowRight, ArrowUpRight, Cable, ChevronDown, ChevronRight, CircleAlert, CircleCheck, CircleOff,
  Info, KeyRound, LoaderCircle, RefreshCw, ShieldAlert, Timer, Unplug,
} from "lucide-react";
import type { ConnectionPanelProps, ConnectionRow, ConnectionSession } from "../../../../../shared/extensionConnectionsIpc";
import { serialLabel } from "../../pendingRequests/list/display";
import { activeRequests, retryable, type ConnectionStateStore, type ShowConfig } from "./connectionState";
import { activity, explanation, sourceName, statusText, toolCount, transport, usage, type Label } from "./connectionText";
import "./connectionRows.css";

interface Props extends Pick<ConnectionPanelProps, "onConnectionRequest"> {
  session: ConnectionSession;
  row: ConnectionRow;
  expanded: boolean;
  checking: boolean;
  distinguish: boolean;
  showConfig: ShowConfig;
  store: ConnectionStateStore;
  label: Label;
  now: number;
  format: (stamp: number) => string;
}

const icons = {
  on: CircleCheck, off: CircleOff, working: LoaderCircle, idle: Unplug, auth: KeyRound, backoff: Timer, failure: CircleAlert,
};
const configuration = ["invalid", "stale", "disabled"];

function Actions({ row, label, store, showConfig, session, checking, onConnectionRequest }: Props) {
  const busy = store.busy(row);
  const requests = activeRequests(row, session);
  if (retryable(row)) return <div className="ec-actions">
    <p>{label(row.users > 1 ? "scopeHelp" : "scopeOne").replace("{n}", String(row.users))}</p>
    <button type="button" className="ec-secondary" data-connection-retry={row.connectionId}
      tabIndex={busy || checking ? -1 : undefined} aria-disabled={busy || checking || undefined}
      onMouseDown={event => { if (busy || checking || event.detail > 1) event.preventDefault(); }}
      onClick={event => {
        if (event.detail > 1 || checking || busy) return;
        event.currentTarget.closest("li")?.querySelector<HTMLButtonElement>("button[data-connection-id]")?.focus();
        void store.retry(row);
      }}><RefreshCw size={14} aria-hidden />{label("retryNow")}</button>
  </div>;
  if (requests.length) return requests.map(request => {
    const serial = serialLabel(request.serial);
    const kind = label(request.kind === "authorization" ? "authorization" : "question");
    return <div className="ec-actions" key={request.serial}>
      <p>{requests.length > 1 ? kind + " · " : request.kind === "question" ? label("inputOne") + " · " : ""}{serial}</p>
      <button type="button" className="ec-secondary" data-connection-request={request.serial}
        aria-label={[label("viewRequest"), kind, serial].join(" · ")}
        disabled={!onConnectionRequest} aria-disabled={checking || !onConnectionRequest || undefined}
        onClick={event => { if (event.detail < 2 && !checking) store.go(row, request, onConnectionRequest); }}>
        {label("viewRequest")}<ArrowUpRight size={15} aria-hidden />
      </button>
    </div>;
  });
  if (row.state === "working") return <div className="ec-actions">
    <button type="button" className="ec-secondary" aria-disabled="true" tabIndex={-1} onMouseDown={event => event.preventDefault()}>
      <LoaderCircle size={14} className="ec-spin" aria-hidden />{statusText(row, label)}
    </button>
  </div>;
  if (configuration.includes(row.reason)) return <div className="ec-actions">
    {row.source === "project" || row.source === "user"
      ? <button type="button" className="ec-secondary" data-connection-config={row.connectionId}
          aria-disabled={busy || checking || undefined} onClick={event => {
            if (event.detail < 2 && !busy && !checking) void store.configure(row, showConfig);
          }}>
          {label("goConfig")}<ArrowRight size={15} aria-hidden />
        </button>
      : <p>{label("accessHint")}</p>}
  </div>;
  return null;
}

function Details(props: Props & { countdown: React.ReactNode }) {
  const { row, label, format, countdown } = props;
  const source = sourceName(row, label, props.distinguish);
  const Icon = ["unsafe", "unsupported", "ambiguous"].includes(row.reason) ? ShieldAlert : Info;
  const showFull = row.name.length > 32 || source.length > 36 || props.distinguish && row.routeId;
  return <section className="ec-detail" aria-label={row.name}>
    {showFull && <p className="ec-full">{row.name} · {source}</p>}
    <p className="ec-impact"><Icon size={15} aria-hidden /><span>{explanation(row, label)}</span></p>
    <dl className="ec-facts">
      <div><dt>{label("clients")}</dt><dd>{usage(row.users, label)}</dd></div>
      <div><dt>{label("attempts")}</dt><dd>{label("tried").replace("{n}", String(row.attempts))}</dd></div>
      <div><dt>{label("next")}</dt><dd>
        {row.state === "backoff" && row.nextRetryAt !== undefined
          ? <><time>{format(row.nextRetryAt)}</time> · {countdown}</>
          : row.state === "working" || row.state === "backoff" ? "—" : label("noMore")}
      </dd></div>
    </dl>
    <div className="ec-trail">
      <h3>{label("history")}</h3>
      <ol>{row.recent.length ? row.recent.map(({ at, reason }, i) =>
        <li key={i}><time>{format(at)}</time>{label(activity[reason])}</li>) : <li>{label("emptyHistory")}</li>}</ol>
    </div>
    <Actions {...props} />
  </section>;
}

export function ConnectionService(props: Props) {
  const { row, session, expanded, label, now, format, store } = props;
  const id = useId();
  const Icon = icons[row.state];
  const Arrow = expanded ? ChevronDown : ChevronRight;
  const source = sourceName(row, label, props.distinguish);
  const status = statusText(row, label);
  const tools = toolCount(row, label);
  const time = format(row.changedAt);
  const seconds = row.nextRetryAt === undefined ? 0 : Math.ceil((row.nextRetryAt - now) / 1000);
  const countdown = <span role="timer" aria-live="off">
    {seconds > 0 ? label("countdown").replace("{n}", String(seconds)) : label("attemptDue")}
  </span>;
  const requests = activeRequests(row, session);
  const subtitle = row.state === "backoff" && row.nextRetryAt !== undefined ? countdown
    : requests.length > 1 ? label("pendingCount").replace("{n}", String(requests.length))
    : requests[0]?.kind === "question" ? label("pendingInput")
    : row.users > 1 ? usage(row.users, label) : null;
  const name = [row.name, source, transport[row.transport], status, tools, label("changed") + " " + time].join(" · ");

  return <li data-connection-state={row.state}>
    <button type="button" className="ec-row" data-connection-id={row.connectionId}
      data-state={row.state} data-reason={row.reason} aria-label={name} aria-expanded={expanded} aria-controls={id}
      onClick={() => store.toggle(row.connectionId)}>
      <span className="ec-symbol"><Cable size={18} aria-hidden /></span>
      <span className="ec-name"><strong className="truncate" title={row.name}>{row.name}</strong>
        <span><span className="truncate" title={source}>{source}</span>·<code>{transport[row.transport]}</code></span>
      </span>
      <span className="ec-status">
        <span className="ec-indicator"><Icon size={15} aria-hidden className={row.state === "working" ? "ec-spin" : ""} />
          <span>{status}</span></span>
        {subtitle && <small>{subtitle}</small>}
      </span>
      <span className="ec-metric">{tools}</span>
      <time className="ec-time">{time}</time>
      <Arrow size={15} aria-hidden />
    </button>
    <div id={id} hidden={!expanded}>
      {expanded && <Details {...props} countdown={countdown} />}
    </div>
  </li>;
}

import { useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  ChevronDown, ChevronRight, CircleAlert, CircleCheck, CircleMinus, CircleStop, CircleX,
  Eye, Info, LoaderCircle, Lock, ShieldAlert, ShieldX, Timer,
} from "lucide-react";
import type { HookHistoryRow } from "../../../../../shared/hookHistoryIpc";
import "./hookRows.css";

type Label = (key: string) => string;
type Row = HookHistoryRow;
const icons = {
  run: LoaderCircle, ok: CircleCheck, blocked: ShieldX, nonzero: CircleX, launch: CircleAlert, failed: CircleAlert,
  timeout: Timer, cancelled: CircleStop, condition: CircleMinus, denied: ShieldAlert,
};

function unstarted(row: Row) {
  return ["denied", "condition", "launch"].includes(row.status);
}
function verified(row: Row) {
  return Number.isSafeInteger(row.turn) && row.turn! > 0;
}
function impact(row: Row, label: Label) {
  const pre = row.event === "preToolCall";
  if (row.status === "ok") return pre ? label("msgPreOK") : "";
  const reason = {
    run: "msgRunning", blocked: "msgBlocked", nonzero: "msgNonzero", launch: "msgLaunch",
    cancelled: "msgCancelled", timeout: "msgTimeout", condition: "msgSkip", denied: "msgDenied", failed: "msgFailed",
  }[row.status];
  const warning = pre && ["launch", "timeout", "failed"].includes(row.status);
  return label(reason) + (warning ? " " + label("msgPreError") : "");
}
function feedback(row: Row, label: Label) {
  const success = row.event === "turnEnd" && row.status === "ok";
  const turn = (key: string, unknown: string) =>
    verified(row) ? label(key).replace("{n}", String(row.turn)) : label(unknown);
  switch (row.feedback) {
    case "pending": return label(success ? "msgQueued" : "msgPending");
    case "append": return turn(success ? "msgAppended" : "msgWarnAppended", "appendUnknownTurn");
    case "input": return turn("msgInput", "inputUnknownTurn");
    case "toolResult": return turn("msgAfter", "toolUnknownTurn");
    case "noFeed": return label("msgEnd");
    default: return "";
  }
}

function times(locale: string) {
  const time: Intl.DateTimeFormatOptions = {
    hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23",
  };
  const lang = locale === "en-US" ? "en-US" : "zh-CN";
  const summary = new Intl.DateTimeFormat(lang, time);
  const detail = new Intl.DateTimeFormat(lang, {
    ...time, year: "numeric", month: "2-digit", day: "2-digit", fractionalSecondDigits: 3, timeZoneName: "shortOffset",
  });
  return (timestamp: number, full = false) => {
    const date = new Date(timestamp);
    if (!Number.isFinite(timestamp) || !Number.isFinite(date.getTime())) return "—";
    return (full ? detail : summary).format(date);
  };
}

function duration(row: Row) {
  const ms = row.durationMs;
  if (unstarted(row) || row.status === "run" || ms === undefined || !Number.isFinite(ms) || ms < 0) return "—";
  return ms >= 1000 && ms % 1000 === 0 ? ms / 1000 + " s" : ms + " ms";
}

interface RowProps {
  row: Row;
  label: Label;
  format: ReturnType<typeof times>;
}

function RunDetails({ row, format, label }: RowProps) {
  const effect = [impact(row, label), feedback(row, label)].filter(Boolean).join(" ");
  const { output } = row;
  const text = output?.text.replaceAll("[hidden]", label("mask")) || (output?.hidden ? label("mask") : "");
  const fields = [
    ["exit", row.exitCode], ["route", row.routeId], ["child", row.childId], ["tool", row.tool], ["event", row.event],
  ];
  return <div className="hh-detail">
    {effect && <p className="hh-effect"><Info size={15} aria-hidden /><span>{effect}</span></p>}
    <dl className="hh-facts">
      <div><dt>{label("clock")}</dt><dd><time>{format(row.startedAt, true)}</time></dd></div>
      {fields.map(([name, value]) => <div key={name}><dt>{label(String(name))}</dt><dd><code>{value ?? "—"}</code></dd></div>)}
    </dl>
    <div className="hh-command">
      {label("command")}<code>{row.executable || "—"}</code>
      {row.hiddenArgs && <small><Lock size={12} aria-hidden />{label("hiddenArgs")}</small>}
    </div>
    <div className="hh-output">
      <strong>{label("output")}</strong>
      {output?.hidden && <span><Eye size={13} aria-hidden />{label("redacted")}</span>}
      {output?.truncated && <span>{label("truncated")}</span>}
    </div>
    {text
      ? <pre tabIndex={0} aria-label={label("output")} title={label("outputHint")} className="scrollbar-thin"><code>{text}</code></pre>
      : <div className="hh-empty-output">{unstarted(row) ? label("notStarted") : row.status === "run" ? "—" : label("noOutput")}</div>}
  </div>;
}

function RunRow({ row, format, label, open, toggle }: RowProps & { open: boolean; toggle: (button: HTMLButtonElement) => void }) {
  const id = useId();
  const { status, exitCode } = row;
  const Icon = icons[status];
  const Arrow = open ? ChevronDown : ChevronRight;
  const source = label(row.source === "user" ? "owner" : row.source)
    + (row.source === "plugin" && row.plugin ? " · " + row.plugin : "");
  const cmd = row.executable ? row.executable + (row.hiddenArgs ? " …" : "") : "—";
  const sub = status === "blocked" ? label("nonzero") + (exitCode == null ? "" : " · " + exitCode)
    : status === "nonzero" && exitCode != null ? label("exit") + " " + exitCode
    : unstarted(row) ? label("notStarted") : "";
  const turn = verified(row) ? label("turn").replace("{n}", String(row.turn)) : "";
  const clock = format(row.startedAt);
  const took = duration(row);
  const name = [label(row.event), source, cmd, label(status), sub, label(row.feedback), turn,
    label("clock") + " " + clock, label("duration") + " " + took].filter(Boolean).join(" · ");
  return <li>
    <button type="button" className="hh-record" data-hook-run={row.id} data-status={status}
      data-event={row.event} data-feedback={row.feedback} aria-expanded={open} aria-controls={id}
      aria-label={name} onClick={event => toggle(event.currentTarget)}>
      <span className="hh-key"><strong>{label(row.event)}</strong>
        <span><span className="truncate" title={source}>{source}</span>·<code title={cmd}>{cmd}</code></span>
      </span>
      <span className="hh-result">
        <span className="hh-status"><Icon size={15} aria-hidden className={status === "run" ? "hh-spin" : ""} />
          <span>{label(status)}</span></span>
        {sub && <small>{sub}</small>}
      </span>
      <span className="hh-feed">
        <span>{label(row.feedback)}</span>
        {turn && <small>{turn}</small>}
      </span>
      <span className="hh-clock"><time>{clock}</time><small>{took}</small></span>
      <Arrow size={15} aria-hidden />
    </button>
    <div id={id} hidden={!open}>{open && <RunDetails row={row} format={format} label={label} />}</div>
  </li>;
}

export function HookRunRows({ rows, label, loading }: { rows: Row[]; label: Label; loading: boolean }) {
  const [expanded, setExpanded] = useState<string[]>([]);
  const revealing = useRef<HTMLButtonElement | null>(null);
  const focus = useRef<string | null>(null);
  const root = useRef<HTMLDivElement>(null);
  const id = useId();
  const lang = label("locale");
  const format = useMemo(() => times(lang), [lang]);
  useLayoutEffect(() => {
    const button = revealing.current;
    revealing.current = null;
    const scroll = button?.closest<HTMLElement>(".scrollbar-thin");
    if (!button || !button.parentElement || !scroll) return;
    const bounds = scroll.getBoundingClientRect();
    const bottom = button.parentElement.getBoundingClientRect().bottom;
    const top = button.getBoundingClientRect().top;
    // 只在用户主动展开时移动，过长的详情从行标题开始阅读。
    scroll.scrollTop += Math.min(Math.max(0, bottom - bounds.bottom + 12), Math.max(0, top - bounds.top - 12));
  }, [expanded]);
  useLayoutEffect(() => {
    if (loading) return;
    const visible = new Set(rows.map(row => row.id));
    setExpanded(ids => ids.every(id => visible.has(id)) ? ids : ids.filter(id => visible.has(id)));
    // 正在查看的行可能由执行中移到已结束，只有原按钮因移动失焦时才恢复。
    if (focus.current && document.activeElement === document.body) {
      const buttons = root.current?.querySelectorAll<HTMLButtonElement>("button[data-hook-run]");
      Array.from(buttons ?? []).find(node => node.dataset.hookRun === focus.current)?.focus();
    }
  }, [rows, loading]);
  if (!rows.length) return null;
  return <div ref={root} onFocus={event => { focus.current = event.target.dataset.hookRun ?? null; }}
    onBlur={event => { if (event.relatedTarget) focus.current = null; }}>
    {["inProgress", "finished"].map(group => {
      const running = group === "inProgress";
      const list = rows.filter(row => (row.status === "run") === running);
      if (!list.length) return null;
      return <section className="hh-group" key={group} aria-labelledby={id + group}>
        <header>
          <h2 id={id + group}>{label(group)} <span>{list.length}</span></h2>
          {!running && <small>{label("newer")}</small>}
        </header>
        <ul>{list.map(row => <RunRow key={row.id} row={row} format={format} label={label}
          open={expanded.includes(row.id)}
          toggle={button => {
            if (!expanded.includes(row.id)) revealing.current = button;
            setExpanded(ids => ids.includes(row.id) ? ids.filter(k => k !== row.id) : [...ids, row.id]);
          }} />)}</ul>
      </section>;
    })}
  </div>;
}

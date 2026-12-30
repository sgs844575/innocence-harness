import * as Dialog from "@radix-ui/react-dialog";
import {
  Activity, Bot, ChevronRight, CircleAlert, CircleHelp, ClipboardList, Inbox, Info, KeyRound,
  LoaderCircle, MessageCircleQuestion, PanelRight, RefreshCw, Shield, UserRound, Users, X,
} from "lucide-react";
import { useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { samePendingRequest, type PendingRequestItem, type PendingRequestRef } from "../../../../../shared/pendingRequestsIpc";
import { serialLabel, sourceLabel } from "./display";
import type { usePendingList } from "./usePendingList";
import "./pendingList.css";

interface Props {
  t: (key: string) => string;
  state: ReturnType<typeof usePendingList>;
  locating?: PendingRequestRef;
  failedRef?: PendingRequestRef;
  error?: "expired" | "archived" | "unavailable";
  onLocate: (item: PendingRequestItem) => void;
  onClose: () => void;
}

const kinds = { permission: "approvals", question: "questions", authorization: "auth" };
const types = { permission: Shield, question: MessageCircleQuestion, authorization: KeyRound };
const sources = { main: UserRound, task: ClipboardList, background: Activity, subagent: Bot, teammate: Users, unknown: CircleHelp };
const errors = { expired: "stale", archived: "archiveHint", unavailable: "goError" };

// 只在不同会话同名时展示简号。同一会话的多张卡仍用同一简号，R 编号各自独立。
function shortIds(items: PendingRequestItem[]) {
  const groups = new Map<string, Set<string>>();
  for (const { title, sessionId } of items) {
    const ids = groups.get(title) ?? new Set<string>();
    ids.add(sessionId);
    groups.set(title, ids);
  }
  const result = new Map<string, string>();
  for (const group of groups.values()) {
    if (group.size < 2) continue;
    let pending = [...group];
    for (let n = 4; pending.length; n++) {
      const counts = new Map<string, number>();
      for (const id of pending) counts.set(id.slice(-n), (counts.get(id.slice(-n)) ?? 0) + 1);
      pending = pending.filter(id => {
        const label = id.slice(-n);
        if (id.length > n && counts.get(label)! > 1) return true;
        result.set(id, label);
        return false;
      });
    }
  }
  return result;
}

function RequestRow({ item, t, suffix, locating, choose }: {
  item: PendingRequestItem;
  t: Props["t"];
  suffix?: string;
  locating?: PendingRequestRef;
  choose: Props["onLocate"];
}) {
  const selected = !!locating && samePendingRequest(item, locating);
  const Icon = types[item.kind];
  const Source = item.surface === "aux" ? PanelRight : sources[item.source];
  const serial = serialLabel(item.serial);
  const title = item.title;
  const project = item.project || t("pending.list.project");
  const origin = sourceLabel(t, item) + (item.archived ? " · " + t("pending.list.archive") : "");
  const type = t("pending.list." + kinds[item.kind]);
  const text = [t("pending.list.go"), type, serial, title, suffix, project, origin].filter(Boolean).join(" · ");
  return <li>
    <button type="button" data-request-serial={item.serial} aria-busy={selected} disabled={!!locating}
      title={text} aria-label={text} onClick={() => choose(item)}>
      <span className="pending-type" data-kind={item.kind}><Icon size={16} aria-hidden />{type}</span>
      <span className="pending-list-summary">
        <span className="pending-title"><span title={title}>{title}</span>{suffix && <code>{suffix}</code>}</span>
        <span className="pending-origin">
          <span title={project}>{project}</span><i>·</i><Source size={13} aria-hidden /><span title={origin}>{origin}</span>
        </span>
      </span>
      <span className="pending-serial" title={t("pending.list.cardId")}>{serial}</span>
      {selected ? <LoaderCircle className="pending-list-spin" size={15} aria-hidden /> : <ChevronRight size={15} aria-hidden />}
    </button>
  </li>;
}

const rowSelector = "button[data-request-serial]";
const rows = (el: HTMLElement) => Array.from(el.querySelectorAll<HTMLButtonElement>(rowSelector));
function focus(el?: HTMLElement | null) {
  el?.focus({ preventScroll: true });
  el?.scrollIntoView?.({ block: "nearest" });
}

export function PendingRequestsDialog({ t, state, locating, error, failedRef, onLocate, onClose }: Props) {
  const { phase, snapshot: { items } } = state;
  const label = (key: string) => t("pending.list." + key);
  const ready = phase === "ready";
  const visible = ready && items.length > 0;
  const dialog = useRef<HTMLDivElement>(null);
  const opener = useRef(document.activeElement);
  const closing = useRef(false);
  const focused = useRef<PendingRequestItem | undefined>(undefined);
  const attempted = useRef<PendingRequestRef | undefined>(undefined);
  const last = useRef(ready ? items : undefined);
  const hadItems = useRef(visible);
  const [notice, announce] = useState("");
  const ids = useMemo(() => shortIds(items), [items]);
  const origin = failedRef ?? attempted.current;
  const retry = error === "unavailable" && origin && ready ? items.find(item => samePendingRequest(item, origin)) : undefined;
  const expired = error === "unavailable" && ready && origin && !retry;
  const status = locating ? "pending" : expired ? "stale" : error ? errors[error] : visible && notice;

  function close() {
    if (closing.current) return;
    closing.current = true;
    onClose();
  }
  function choose(item: PendingRequestItem) {
    if (locating || closing.current || !ready) return;
    attempted.current = item;
    dialog.current?.focus({ preventScroll: true });
    onLocate(item);
  }

  useLayoutEffect(() => {
    const el = dialog.current;
    if (!el) return;
    if (locating) {
      attempted.current = locating;
      el.focus({ preventScroll: true });
    } else if (error === "unavailable" && retry) focus(el.querySelector<HTMLButtonElement>("[data-retry-locate]"));
    else if (error === "archived" && origin) focus(rows(el).find(r => r.dataset.requestSerial === String(origin.serial)));
    else if (error === "expired" || expired || !ready) el.focus({ preventScroll: true });
  }, [error, locating, phase, retry?.serial]);

  useLayoutEffect(() => {
    if (!ready) return;
    const old = last.current;
    last.current = items;
    if (items.length) hadItems.current = true;
    if (!old || old === items) return;
    if (items.length !== old.length) announce(items.length > old.length ? "newNotice" : "removed");
    const active = focused.current;
    const el = dialog.current;
    if (!el || !active || items.some(item => samePendingRequest(item, active))) return;
    focused.current = undefined;
    if (locating || error) return;
    const i = old.findIndex(item => samePendingRequest(item, active));
    focus(rows(el)[Math.min(i, items.length - 1)] ?? el);
  }, [items, ready, error, locating]);

  function keyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (event.defaultPrevented || event.nativeEvent.isComposing || event.keyCode === 229 ||
        event.ctrlKey || event.metaKey || event.altKey) return;
    if (event.repeat && (event.key === "Enter" || event.key === " ")) event.preventDefault();
    if (event.key === "Tab" && event.target === event.currentTarget) {
      const enabled = event.currentTarget.querySelectorAll<HTMLButtonElement>("button:enabled");
      event.preventDefault();
      focus(enabled[event.shiftKey ? enabled.length - 1 : 0]);
      return;
    }
    if (!visible || locating || !["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
    event.preventDefault();
    const buttons = rows(event.currentTarget);
    const i = buttons.findIndex(btn => document.activeElement === btn);
    const n = buttons.length;
    const next = event.key === "Home" ? 0 : event.key === "End" ? n - 1 :
      event.key === "ArrowDown" ? (i + 1) % n : i <= 0 ? n - 1 : i - 1;
    focus(buttons[next]);
  }

  const loading = phase === "loading";
  const failed = !ready && !loading;
  const EmptyIcon = loading ? LoaderCircle : failed ? CircleAlert : Inbox;
  return <Dialog.Root open onOpenChange={open => { if (!open) close(); }}>
    <Dialog.Portal>
      <Dialog.Overlay className="pending-overlay" data-pending-overlay="" data-testid="pending-overlay"
        onMouseDown={event => event.preventDefault()} onClick={close} />
      <Dialog.Content ref={dialog} className="pending-requests" lang={label("locale")}
        aria-modal="true" aria-busy={!!locating} aria-describedby={undefined} tabIndex={-1}
        data-pending-requests="" data-testid="pending-requests"
        onOpenAutoFocus={event => { event.preventDefault(); dialog.current?.focus({ preventScroll: true }); }}
        onCloseAutoFocus={event => {
          event.preventDefault();
          // 选中请求后由原卡接管焦点。只有明确取消才返回打开入口。
          if (!closing.current) return;
          const from = opener.current;
          const blocked = ":disabled,[inert],[aria-hidden=true],[hidden]";
          if (from instanceof HTMLElement && from !== document.body && from.isConnected && !from.closest(blocked)) focus(from);
          else focus(Array.from(document.querySelectorAll<HTMLElement>("button[data-pending-entry]")).find(el => !el.closest(blocked)));
        }}
        onInteractOutside={event => event.preventDefault()}
        onEscapeKeyDown={event => { if (event.repeat || event.isComposing || event.keyCode === 229) event.preventDefault(); }}
        onClickCapture={event => { if (event.detail > 1) { event.preventDefault(); event.stopPropagation(); } }}
        onKeyDown={keyDown}
        onFocusCapture={event => {
          const serial = event.target.dataset.requestSerial;
          focused.current = serial ? items.find(item => String(item.serial) === serial) : undefined;
        }}
      >
        <header><Inbox size={18} aria-hidden /><Dialog.Title>{label("need")}</Dialog.Title>
          {ready && <span>{label("itemCount").replace("{n}", String(items.length))}</span>}
          <button type="button" aria-label={label("close")} title={label("close")} onClick={close}><X size={16} aria-hidden /></button>
        </header>
        {visible && <p className="pending-guide">{label("atSource")}</p>}
        {status && <div className="pending-update" role="status">
          {locating ? <LoaderCircle className="pending-list-spin" size={15} aria-hidden /> : <Info size={15} aria-hidden />}
          <span>{label(status)}</span>
          {retry && !locating && <button type="button" data-testid="pending-retry-locate" data-retry-locate=""
            onClick={() => choose(retry)}>{label("retryNow")}</button>}
        </div>}
        {visible ? <ul className="scrollbar-thin" aria-label={label("need")}>
          {items.map(item => <RequestRow key={item.serial} item={item} suffix={ids.get(item.sessionId)}
            t={t} locating={locating} choose={choose} />)}
        </ul> : <div className="pending-empty" role={failed ? "alert" : "status"}>
          <EmptyIcon size={loading ? 16 : 25} className={loading ? "pending-list-spin" : ""} aria-hidden />
          <strong>{label(loading ? "loadingMessage" : failed ? "errorTitle" : hadItems.current ? "complete" : "noPending")}</strong>
          {failed && <><span>{label("errorHint")}</span>
            <button type="button" data-testid="pending-retry" onClick={state.refresh} disabled={!!locating}>
              <RefreshCw size={14} aria-hidden />{label("retry")}
            </button></>}
        </div>}
      </Dialog.Content>
    </Dialog.Portal>
  </Dialog.Root>;
}

import type { KeyboardEvent, MouseEvent } from "react";
import { Activity, Bot, CircleHelp, ClipboardList, PanelRight, UserRound, Users } from "lucide-react";
import type { PendingRequestItem } from "../../../../../shared/pendingRequestsIpc";
import { serialLabel, sourceLabel } from "../list/display";
import "./cards.css";

type Translate = (key: string) => string;

export interface CardIdentity {
  item?: PendingRequestItem;
  destination?: PendingRequestItem;
}

export function guardRepeat(event: KeyboardEvent<HTMLElement>) {
  if (event.target instanceof HTMLTextAreaElement || event.target instanceof HTMLInputElement) return;
  if (event.repeat && ["Enter", " ", "Escape"].includes(event.key)) {
    event.preventDefault();
    event.stopPropagation();
  }
}

export function guardClick(event: MouseEvent<HTMLElement>) {
  if (event.detail < 2 || !(event.target instanceof Element) || !event.target.closest("button")) return;
  event.preventDefault();
  event.stopPropagation();
}

function guardCardKey(event: KeyboardEvent<HTMLElement>) {
  if (event.nativeEvent.isComposing || event.keyCode === 229) return;
  // 定位焦点在外壳时不翻页，不代点。按钮和文本框仍按各自的键盘语义操作。
  if (event.target === event.currentTarget && (event.key === " " || event.key === "Enter")) {
    event.preventDefault();
    event.stopPropagation();
    return;
  }
  guardRepeat(event);
}

export function cardAttributes(t: Translate, title: string, requestId: string, { item, destination }: CardIdentity) {
  return {
    role: "alertdialog",
    tabIndex: -1,
    "aria-label": item ? [title, sourceLabel(t, item), serialLabel(item.serial)].join(" · ") : title,
    "data-request-id": requestId,
    "data-request-serial": item?.serial,
    "data-located": destination ? true : undefined,
    onKeyDownCapture: guardCardKey,
    onClickCapture: guardClick,
  };
}

const icons = {
  main: UserRound, task: ClipboardList, subagent: Bot, teammate: Users, background: Activity, unknown: CircleHelp,
};

export function CardOrigin({ t, item }: { t: Translate; item: PendingRequestItem }) {
  const Icon = item.surface === "aux" ? PanelRight : icons[item.source];
  return <span className="request-origin">
    <Icon size={14} strokeWidth={1.5} aria-hidden />
    <span>{t("permission.card.sourceLabel")} · {sourceLabel(t, item)}</span>
    <code title={t("pending.card.request")}>{serialLabel(item.serial)}</code>
  </span>;
}

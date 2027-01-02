import { useShortcuts } from "../../../state/shortcuts";
import { CircleAlert, Inbox, LoaderCircle } from "lucide-react";
import type { usePendingList } from "./usePendingList";
import "./pendingList.css";

export function PendingRequestsEntry({ t, state, compact, expanded, onOpen }: {
  t: (key: string) => string;
  state: ReturnType<typeof usePendingList>;
  compact?: boolean;
  expanded?: boolean;
  onOpen: () => void;
}): React.JSX.Element | null {
  const shortcut = useShortcuts().label("pending");
  if (state.phase === "unavailable") return null;
  const count = state.snapshot.items.length;
  const title = t("pending.list.need");
  const text = state.phase === "ready" ? t("pending.list.itemCount").replace("{n}", String(count)) :
    t("pending.list." + state.phase);
  const label = title + " · " + text;
  return <button type="button" data-pending-entry="" data-testid="pending-entry" onClick={onOpen}
    aria-haspopup="dialog" aria-expanded={!!expanded} aria-label={label} title={shortcut ? `${label} (${shortcut})` : label}
    className={"app-no-drag pending-list-entry" + (compact ? " pending-mini" : "")}>
    <Inbox size={16} aria-hidden />
    {!compact && <span className="pending-list-entry-text">{title}</span>}
    {state.phase === "loading" ? <LoaderCircle className="pending-list-spin" size={15} aria-hidden /> :
      state.phase === "failed" ? <CircleAlert size={15} aria-hidden /> :
      count > 0 && <span className="pending-count">{count}</span>}
  </button>;
}

import { Archive, ArrowUpToLine, GitFork, LoaderCircle, Pin, X } from "lucide-react";
import type { Session } from "../../../shared/ipc";
import { relativeTime } from "../lib/time";
import { rowSlot } from "../state/sidebarGroups";
import { ChangeCounts } from "./ChangeCounts";
import { OverflowFade } from "./OverflowFade";
import { useSessionAgents, type SidebarAgentGroup } from "./sidebar/SidebarAgents";

/** 侧栏共用会话行：四态状态槽、右缘渐隐标题、时间/增删数与悬停动作原位让位。 */
export function SessionRow({
  t,
  session,
  active,
  running,
  agents,
  pinned = false,
  unread = false,
  changes,
  onSelect,
  onArchive,
  archiveLabel,
  onMoveToTop,
  onRemoveFromGroup,
  draggable = false,
}: {
  t: (key: string) => string;
  session: Session;
  active: boolean;
  running: boolean;
  agents?: SidebarAgentGroup;
  /** 置顶会话：状态槽显示图钉；运行态优先。 */
  pinned?: boolean;
  unread?: boolean;
  /** 仅当前会话且其项目有统计时传入；传入后隐藏相对时间。 */
  changes?: { additions: number; deletions: number };
  onSelect: (id: string) => void;
  onArchive: (id: string) => void;
  archiveLabel: string;
  /** 分组内行：移动到顶部。 */
  onMoveToTop?: (id: string) => void;
  /** 分组内行：移出分组（回未分组区）。 */
  onRemoveFromGroup?: (id: string) => void;
  /** 分组视图行可拖拽（拖到分组/未分组放置区移动归属）。 */
  draggable?: boolean;
}): React.JSX.Element {
  const slot = rowSlot({ running: running || !!agents, pinned, unread });
  const { parent, toggle, list } = useSessionAgents(t, session, agents);
  const actionButton =
    "grid size-(--layout-sidebar-icon-btn) place-items-center rounded-(--radius-control-sm) text-(--color-text-secondary) transition-colors duration-(--duration-quick) hover:bg-(--color-row-hover) hover:text-(--color-foreground) motion-reduce:transition-none";

  const row = (
    <li
      data-slot-state={slot}
      className={`group flex h-(--layout-sidebar-row-height) min-w-0 items-center rounded-(--radius-row) transition-colors duration-(--duration-quick) ease-(--ease-smooth-out) motion-reduce:transition-none ${
        active
          ? "bg-(--color-row-selected) [--session-row-fade:var(--color-row-selected-solid)]"
          : "[--session-row-fade:var(--color-sidebar)] hover:bg-(--color-row-hover) hover:[--session-row-fade:var(--color-row-hover-solid)]"
      }`}
      draggable={draggable}
      onDragStart={
        draggable
          ? (event) => {
              if (event.dataTransfer) {
                event.dataTransfer.setData("text/plain", session.id);
                event.dataTransfer.effectAllowed = "move";
              }
            }
          : undefined
      }
    >
      <button
        ref={parent}
        data-sidebar-session-id={session.id}
        type="button"
        onClick={() => onSelect(session.id)}
        aria-current={active ? "page" : undefined}
        aria-description={session.forkedFrom ? t("chat.fork.childTime") : undefined}
        className={`flex h-full min-w-0 flex-1 items-center gap-2 py-1 pr-(--layout-row-padding-end) pl-2 text-left ${
          active
            ? "font-(--font-weight-emphasis) text-(--color-foreground-strong)"
            : "text-(--color-foreground)"
        }`}
      >
        <span
          data-testid="session-row-slot"
          className="grid size-(--icon-size-sm) shrink-0 place-items-center text-(--color-text-secondary)"
        >
          {slot === "empty" && session.forkedFrom && <GitFork size={14} strokeWidth={1.5} aria-hidden />}
          {slot === "running" && (
            <LoaderCircle
              size={16}
              strokeWidth={1.5}
              aria-label={t("dock.status.running")}
              className="animate-spin text-(--color-accent) [animation-duration:var(--duration-slow)] motion-reduce:animate-none"
            />
          )}
          {slot === "pin" && (
            <Pin size={16} strokeWidth={1.5} className="text-(--color-status-pinned)" aria-hidden />
          )}
          {slot === "unread" && (
            <span
              className="size-(--layout-dot-unread) rounded-full bg-(--color-status-unread)"
              aria-hidden
            />
          )}
        </span>
        <OverflowFade text={session.title} fadeColor="var(--session-row-fade)" />
      </button>

      <span className="mr-1 flex shrink-0 items-center">
        <span
          data-testid="session-row-meta"
          className="transition-opacity duration-(--duration-quick) group-hover:hidden group-focus-within:hidden motion-reduce:transition-none"
        >
          {changes ? (
            <ChangeCounts t={t} additions={changes.additions} deletions={changes.deletions} />
          ) : !agents && (
            <time
              className="text-(length:--font-size-meta) leading-(--layout-capsule-secondary-line-height) tabular-nums text-(--color-text-secondary)"
              dateTime={new Date(session.updatedAt).toISOString()}
            >
              {relativeTime(t, session.updatedAt)}
            </time>
          )}
        </span>
        <span
          data-testid="session-row-actions"
          className="hidden items-center opacity-0 transition-opacity duration-(--duration-quick) group-hover:flex group-hover:opacity-100 group-focus-within:flex group-focus-within:opacity-100 motion-reduce:transition-none"
        >
          <button
            type="button"
            aria-label={archiveLabel}
            title={archiveLabel}
            onClick={() => onArchive(session.id)}
            className={actionButton}
          >
            <Archive size={14} strokeWidth={1.5} aria-hidden />
          </button>
          {onMoveToTop && (
            <button
              type="button"
              aria-label={t("sidebar.group.moveToTop")}
              title={t("sidebar.group.moveToTop")}
              onClick={() => onMoveToTop(session.id)}
              className={actionButton}
            >
              <ArrowUpToLine size={14} strokeWidth={1.5} aria-hidden />
            </button>
          )}
          {onRemoveFromGroup && (
            <button
              type="button"
              aria-label={t("sidebar.group.remove")}
              title={t("sidebar.group.remove")}
              onClick={() => onRemoveFromGroup(session.id)}
              className={actionButton}
            >
              <X size={14} strokeWidth={1.5} aria-hidden />
            </button>
          )}
        </span>
      </span>
      {toggle}
    </li>
  );
  return <>{row}{list}</>;
}

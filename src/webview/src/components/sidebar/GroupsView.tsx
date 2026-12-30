import { useMemo, useState } from "react";
import { Check, Hash, MessageSquarePlus, Plus, X } from "lucide-react";
import type { Session } from "../../../../shared/ipc";
import type { SidebarGroup } from "../../../../shared/sidebarIpc";
import { pinnedFirst } from "../../state/sidebarTree";
import { Popover } from "../ui/Popover";
import { SessionRow } from "../SessionRow";
import { SidebarSection } from "./SidebarSection";
import type { SidebarAgentGroups } from "./SidebarAgents";

/** 分组动作（App 装配，经 Sidebar 透传）。 */
export interface GroupActions {
  createGroup: (name: string, color: string) => void;
  /** 移入分组；groupId = null 移出到未分组。 */
  moveSession: (id: string, groupId: string | null) => void;
  /** 组内置顶。 */
  moveToTop: (groupId: string, sessionId: string) => void;
  /** 组内新建会话（建空会话并归入该组）。 */
  newSessionInGroup: (groupId: string) => void;
  /** 删除分组（成员会话回落未分组，不删会话）。 */
  deleteGroup: (groupId: string) => void;
}

export const GROUP_COLORS = ["gray", "red", "orange", "yellow", "green", "blue", "purple"] as const;

/** 分组颜色 id → token 变量（未知 id 回落 gray）。 */
export function groupColorVar(color: string | undefined): string {
  const id = (GROUP_COLORS as readonly string[]).includes(color ?? "") ? color : "gray";
  return `var(--color-group-${id})`;
}

/** 「+」新建分组弹层：名称输入（默认 New Group）+ 七色单选；Enter/创建提交。 */
export function CreateGroupPopover({
  t,
  onCreate,
}: {
  t: (key: string) => string;
  onCreate: (name: string, color: string) => void;
}): React.JSX.Element {
  const [open, setOpen] = useState(false);
  const [name, setName] = useState("");
  const [color, setColor] = useState<string>("gray");
  const submit = (): void => {
    onCreate(name.trim() || t("sidebar.group.namePlaceholder"), color);
    setOpen(false);
    setName("");
    setColor("gray");
  };

  return (
    <Popover
      open={open}
      onOpenChange={setOpen}
      side="bottom"
      align="end"
      contentClassName="w-(--layout-group-pop-width) p-2"
      trigger={
        <button
          type="button"
          aria-label={t("sidebar.group.create")}
          title={t("sidebar.group.create")}
          className="grid size-(--layout-sidebar-icon-btn) place-items-center rounded-(--radius-control-sm) text-(--color-text-secondary) transition-colors duration-(--duration-quick) hover:bg-(--color-row-hover) hover:text-(--color-foreground) motion-reduce:transition-none"
        >
          <Plus size={14} strokeWidth={1.5} aria-hidden />
        </button>
      }
    >
      <input
        autoFocus
        value={name}
        onChange={(event) => setName(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === "Enter") submit();
        }}
        placeholder={t("sidebar.group.namePlaceholder")}
        aria-label={t("sidebar.group.namePlaceholder")}
        className="h-(--layout-sidebar-row-height) w-full rounded-(--radius-control) border border-(--color-border) bg-(--color-surface) px-2 text-(length:--font-size-small) text-(--color-foreground) outline-none placeholder:text-(--color-faint) focus:border-(--color-accent) focus:shadow-(--shadow-focus)"
      />
      <div className="mb-1 mt-3 px-2 text-(length:--font-size-meta) font-(--font-weight-emphasis) text-(--color-text-tertiary)">
        {t("sidebar.group.color")}
      </div>
      <ul>
        {GROUP_COLORS.map((id) => (
          <li key={id}>
            <button
              type="button"
              onClick={() => setColor(id)}
              aria-pressed={color === id}
              className="flex h-(--layout-control-height) w-full items-center gap-2 rounded-(--radius-row) px-2 text-left text-(length:--font-size-small) text-(--color-foreground) transition-colors duration-(--duration-quick) hover:bg-(--color-hover) motion-reduce:transition-none"
            >
              <span
                className="size-2 shrink-0 rounded-full"
                style={{ background: groupColorVar(id) }}
                aria-hidden
              />
              {t(`sidebar.group.color.${id}`)}
              {color === id && <Check size={14} strokeWidth={1.5} className="ml-auto shrink-0 text-(--color-foreground)" aria-hidden />}
            </button>
          </li>
        ))}
      </ul>
      <div className="mt-2 flex justify-end">
        <button
          type="button"
          onClick={submit}
          className="inline-flex h-(--layout-sidebar-row-height) items-center rounded-(--radius-control) bg-(--color-brand) px-3 text-(length:--font-size-small) font-(--font-weight-emphasis) text-(--color-inverse) transition-opacity duration-(--duration-quick) hover:opacity-85 motion-reduce:transition-none"
        >
          {t("sidebar.group.create")}
        </button>
      </div>
    </Popover>
  );
}

export function GroupsView({
  t,
  groups,
  sessions,
  archived,
  pinned = {},
  unread = {},
  activeId,
  runningIds,
  agents,
  changesByRoot,
  collapsed,
  onToggleCollapsed,
  onSelect,
  onArchive,
  groupActions,
}: {
  t: (key: string) => string;
  groups: readonly SidebarGroup[];
  sessions: Session[];
  archived: Readonly<Record<string, boolean>>;
  /** 置顶标记（组内/未分组区内稳定排前 + 行首 Pin 图标）。 */
  pinned?: Readonly<Record<string, boolean>>;
  unread?: Readonly<Record<string, boolean>>;
  activeId: string | null;
  runningIds?: ReadonlySet<string>;
  agents?: SidebarAgentGroups;
  changesByRoot?: Readonly<Record<string, { additions: number; deletions: number } | undefined>>;
  collapsed: ReadonlySet<string>;
  onToggleCollapsed: (id: string) => void;
  onSelect: (id: string) => void;
  onArchive: (id: string) => void;
  groupActions?: GroupActions;
}): React.JSX.Element {
  const [dropTarget, setDropTarget] = useState<string | null>(null);
  const byId = useMemo(() => new Map(sessions.map((session) => [session.id, session])), [sessions]);
  const visible = (id: string): Session | null => {
    const session = byId.get(id);
    return session && archived[session.id] !== true ? session : null;
  };
  const groupedIds = new Set(groups.flatMap((group) => group.sessionIds));
  const ungrouped = pinnedFirst(
    sessions.filter((session) => !groupedIds.has(session.id) && archived[session.id] !== true),
    pinned,
  );

  const allowDrop = (target: string) => (event: React.DragEvent) => {
    if (!event.dataTransfer.types.includes("text/plain")) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = "move";
    setDropTarget(target);
  };
  const handleDrop = (target: string) => (event: React.DragEvent) => {
    event.preventDefault();
    setDropTarget(null);
    const id = event.dataTransfer.getData("text/plain");
    if (id) groupActions?.moveSession(id, target === "__ungrouped__" ? null : target);
  };
  const renderSession = (session: Session, groupId?: string): React.JSX.Element => {
    const root = session.workspaceRoot?.trim() ?? "";
    return (
      <SessionRow
        key={session.id}
        t={t}
        session={session}
        active={session.id === activeId}
        running={runningIds?.has(session.id) === true}
        agents={agents?.get(session.id)}
        pinned={pinned[session.id] === true}
        unread={unread[session.id] === true}
        changes={session.id === activeId ? changesByRoot?.[root] : undefined}
        onSelect={onSelect}
        onArchive={onArchive}
        archiveLabel={t("sidebar.archive")}
        draggable={Boolean(groupActions)}
        onMoveToTop={groupActions && groupId ? (id) => groupActions.moveToTop(groupId, id) : undefined}
        onRemoveFromGroup={groupActions && groupId ? (id) => groupActions.moveSession(id, null) : undefined}
      />
    );
  };
  const actionButton =
    "grid size-(--layout-sidebar-icon-btn) place-items-center rounded-(--radius-control-sm) text-(--color-text-secondary) transition-colors duration-(--duration-quick) hover:bg-(--color-row-hover) hover:text-(--color-foreground) motion-reduce:transition-none";

  return (
    <div className="flex flex-col gap-3">
      <SidebarSection
        title={t("sidebar.groups")}
        actions={groupActions ? <CreateGroupPopover t={t} onCreate={groupActions.createGroup} /> : undefined}
      >
        {groups.map((group) => {
          const members = pinnedFirst(
            group.sessionIds.map(visible).filter((session): session is Session => session !== null),
            pinned,
          );
          const isCollapsed = collapsed.has(group.id);
          return (
            <section
              key={group.id}
              onDragOver={allowDrop(group.id)}
              onDragLeave={() => setDropTarget((current) => (current === group.id ? null : current))}
              onDrop={handleDrop(group.id)}
              className={`min-w-0 rounded-(--radius-row) ${dropTarget === group.id ? "bg-(--color-selected)" : ""}`}
            >
              <div className="group mx-2 flex h-(--layout-sidebar-row-height) min-w-0 items-center gap-(--layout-list-gap) rounded-(--radius-row) pr-(--layout-row-padding-end) transition-colors duration-(--duration-quick) hover:bg-(--color-row-hover) motion-reduce:transition-none">
                <button
                  type="button"
                  onClick={() => onToggleCollapsed(group.id)}
                  aria-expanded={!isCollapsed}
                  aria-label={`${isCollapsed ? t("sidebar.expand") : t("sidebar.collapse")} ${group.name}`}
                  title={`${isCollapsed ? t("sidebar.expand") : t("sidebar.collapse")} ${group.name}`}
                  className="flex h-full min-w-0 flex-1 items-center gap-2 rounded-(--radius-row) px-(--layout-row-padding-inline) text-left text-(length:--font-size-body) whitespace-nowrap"
                >
                  <Hash size={16} strokeWidth={1.5} style={{ color: groupColorVar(group.color) }} aria-hidden />
                  <span className="min-w-0 truncate text-(--color-text-secondary) transition-colors duration-(--duration-quick) group-hover:text-(--color-foreground) motion-reduce:transition-none">
                    {group.name}
                  </span>
                </button>
                {groupActions && (
                  <span className="hidden items-center gap-(--layout-list-gap) opacity-0 transition-opacity duration-(--duration-quick) group-hover:flex group-hover:opacity-100 group-focus-within:flex group-focus-within:opacity-100 motion-reduce:transition-none">
                    <button
                      type="button"
                      onClick={() => groupActions.newSessionInGroup(group.id)}
                      aria-label={t("sidebar.group.newSession")}
                      title={t("sidebar.group.newSession")}
                      className={actionButton}
                    >
                      <MessageSquarePlus size={14} strokeWidth={1.5} aria-hidden />
                    </button>
                    <button
                      type="button"
                      onClick={() => groupActions.deleteGroup(group.id)}
                      aria-label={t("sidebar.group.delete")}
                      title={t("sidebar.group.delete")}
                      className={actionButton}
                    >
                      <X size={14} strokeWidth={1.5} aria-hidden />
                    </button>
                  </span>
                )}
              </div>
              {!isCollapsed &&
                (members.length === 0 ? (
                  groupActions ? (
                    <button
                      type="button"
                      onClick={() => groupActions.newSessionInGroup(group.id)}
                      className="mx-2 my-1 flex w-[calc(100%-16px)] items-center justify-center rounded-(--radius-row) border border-dashed border-(--color-border) px-2 py-1.5 text-(--color-text-tertiary) transition-colors duration-(--duration-quick) hover:border-(--color-border-hover) hover:text-(--color-muted) motion-reduce:transition-none"
                    >
                      {t("sidebar.group.empty")}
                    </button>
                  ) : null
                ) : (
                  <ul className="flex flex-col pl-2 pt-1">{members.map((session) => renderSession(session, group.id))}</ul>
                ))}
            </section>
          );
        })}
      </SidebarSection>

      {ungrouped.length > 0 && (
        <section>
            <p className="px-4 py-1 text-(length:--font-size-small) font-(--font-weight-medium) text-(--color-text-secondary)">
            {t("sidebar.ungrouped")}
          </p>
          <ul
            onDragOver={allowDrop("__ungrouped__")}
            onDragLeave={() => setDropTarget((current) => (current === "__ungrouped__" ? null : current))}
            onDrop={handleDrop("__ungrouped__")}
            className={`flex flex-col rounded-(--radius-row) px-2 ${dropTarget === "__ungrouped__" ? "bg-(--color-selected)" : ""}`}
          >
            {ungrouped.map((session) => renderSession(session))}
          </ul>
        </section>
      )}
      {groups.length === 0 && ungrouped.length === 0 && (
        <div className="px-2 py-3 text-center text-(--color-muted)">{t("sidebar.empty")}</div>
      )}
    </div>
  );
}

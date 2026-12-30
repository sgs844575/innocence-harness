import { useMemo, useState } from "react";
import {
  ChevronRight,
  Expand,
  Folder,
  ListTree,
  MessageSquarePlus,
  MoreHorizontal,
  Plus,
  Shrink,
} from "lucide-react";
import type { Session } from "../../../shared/ipc";
import { partitionPinned } from "../state/sidebarGroups";
import type { ProjectNode } from "../state/sidebarTree";
import { ChangeCounts } from "./ChangeCounts";
import { SessionRow } from "./SessionRow";
import { DropdownMenu, DropdownMenuItem } from "./ui/DropdownMenu";
import { SidebarSection } from "./sidebar/SidebarSection";
import type { SidebarSort } from "./sidebar/SidebarListHeader";
import { visibleParents, type SidebarAgentGroups } from "./sidebar/SidebarAgents";

/** 顶层任务分区 id（收起全部沿用本地折叠状态）。 */
export const GROUP_ID_TASKS = "__grp_tasks__";
/** 保留旧常量，避免外部导入断裂；新结构不再渲染可拖拽的项目顶层分组。 */
export const GROUP_ID_PROJECTS = "__grp_projects__";

interface Props {
  t: (key: string) => string;
  tree: readonly ProjectNode[];
  sessions: readonly Session[];
  sort: SidebarSort;
  activeId: string | null;
  runningIds?: ReadonlySet<string>;
  agents?: SidebarAgentGroups;
  pinned?: Readonly<Record<string, boolean>>;
  unread?: Readonly<Record<string, boolean>>;
  changesByRoot?: Readonly<Record<string, { additions: number; deletions: number } | undefined>>;
  collapsed: ReadonlySet<string>;
  allCollapsed: boolean;
  onToggleCollapsed: (id: string) => void;
  onToggleCollapseAll: () => void;
  onSelect: (id: string) => void;
  onArchive: (id: string) => void;
  onNewSession: () => void;
  onNewProject?: () => void;
  onNewTaskInProject?: (root: string) => void;
  onOpenProjectFiles?: (root: string) => void;
  onRevealProject?: (root: string) => void;
}

export function SidebarProjectTree({
  t,
  tree,
  sessions,
  sort,
  activeId,
  runningIds,
  agents,
  pinned = {},
  unread = {},
  changesByRoot,
  collapsed,
  allCollapsed,
  onToggleCollapsed,
  onToggleCollapseAll,
  onSelect,
  onArchive,
  onNewSession,
  onNewProject,
  onNewTaskInProject,
  onOpenProjectFiles,
  onRevealProject,
}: Props): React.JSX.Element {
  const [expandedProjects, setExpandedProjects] = useState<ReadonlySet<string>>(new Set());
  const { pinnedSessions, restIds } = useMemo(() => {
    const model = partitionPinned(sessions, pinned);
    return { pinnedSessions: model.pinned, restIds: new Set(model.rest.map((session) => session.id)) };
  }, [sessions, pinned]);

  const compare = (a: Session, b: Session): number =>
    sort === "updated" ? b.updatedAt - a.updatedAt : b.createdAt - a.createdAt;
  const latest = (node: ProjectNode): number =>
    Math.max(...node.sessions.map((session) => (sort === "updated" ? session.updatedAt : session.createdAt)));
  const projectNodes = tree
    .filter((node) => node.id !== "")
    .map((node) => ({
      ...node,
      sessions: node.sessions.filter((session) => restIds.has(session.id)).sort(compare),
    }))
    .sort((a, b) => latest(b) - latest(a));
  const taskNode = tree.find((node) => node.id === "");
  const taskSessions = (taskNode?.sessions ?? [])
    .filter((session) => restIds.has(session.id))
    .sort(compare);

  const renderSession = (session: Session): React.JSX.Element => {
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
      />
    );
  };

  const renderProject = (node: ProjectNode): React.JSX.Element => {
    const isCollapsed = collapsed.has(node.id);
    const expanded = expandedProjects.has(node.id);
    const slice = visibleParents(node.sessions, expanded, activeId, agents);
    const changes = changesByRoot?.[node.id];
    const hasActions = Boolean(onRevealProject || onOpenProjectFiles || onNewTaskInProject);
    const actionButton =
      "grid size-(--layout-sidebar-icon-btn) place-items-center rounded-(--radius-control-sm) text-(--color-text-secondary) transition-colors duration-(--duration-quick) hover:bg-(--color-row-hover) hover:text-(--color-foreground) motion-reduce:transition-none";

    return (
      <section key={node.id}>
        <div className="group ml-2 flex h-(--layout-sidebar-section-height) min-w-0 items-center gap-(--layout-list-gap) rounded-(--radius-row) pr-(--layout-row-padding-end) transition-colors duration-(--duration-quick) hover:bg-(--color-row-hover) motion-reduce:transition-none">
          <button
            type="button"
            onClick={() => onToggleCollapsed(node.id)}
            aria-expanded={!isCollapsed}
            aria-label={`${isCollapsed ? t("sidebar.expand") : t("sidebar.collapse")} ${node.name}`}
            title={`${isCollapsed ? t("sidebar.expand") : t("sidebar.collapse")} ${node.name}`}
            className="flex h-full min-w-0 flex-1 items-center gap-2 rounded-(--radius-row) px-2 text-left text-(length:--font-size-small) font-(--font-weight-medium) whitespace-nowrap"
          >
            <ChevronRight
              size={12}
              strokeWidth={1.5}
              className={`shrink-0 text-(--color-faint) transition-transform duration-(--duration-quick) ease-(--ease-smooth-out) motion-reduce:transition-none ${isCollapsed ? "" : "rotate-90"}`}
              aria-hidden
            />
            <Folder size={16} strokeWidth={1.5} className="shrink-0 text-(--color-text-secondary)" aria-hidden />
            <span className="min-w-0 truncate text-(--color-text-secondary) transition-colors duration-(--duration-quick) group-hover:text-(--color-foreground) group-focus-within:text-(--color-foreground) motion-reduce:transition-none">
              {node.name}
            </span>
          </button>
          {(changes || hasActions) && (
            <span className="ml-auto flex shrink-0 items-center">
              {changes && (
                <span className="transition-opacity duration-(--duration-quick) group-hover:hidden group-focus-within:hidden motion-reduce:transition-none">
                  <ChangeCounts t={t} additions={changes.additions} deletions={changes.deletions} />
                </span>
              )}
              {hasActions && (
                <span className="hidden items-center gap-(--layout-list-gap) opacity-0 transition-opacity duration-(--duration-quick) group-hover:flex group-hover:opacity-100 group-focus-within:flex group-focus-within:opacity-100 motion-reduce:transition-none">
                  {onRevealProject && (
                    <DropdownMenu
                      align="end"
                      sideOffset={4}
                      trigger={
                        <button
                          type="button"
                          aria-label={t("sidebar.project.menu")}
                          title={t("sidebar.project.menu")}
                          className={actionButton}
                        >
                          <MoreHorizontal size={14} strokeWidth={1.5} aria-hidden />
                        </button>
                      }
                    >
                      <DropdownMenuItem onSelect={() => onRevealProject(node.id)}>
                        {t("titlebar.menu.openExplorer")}
                      </DropdownMenuItem>
                      <DropdownMenuItem
                        onSelect={() => void navigator.clipboard?.writeText(node.id).catch(() => undefined)}
                      >
                        {t("titlebar.menu.copyPath")}
                      </DropdownMenuItem>
                    </DropdownMenu>
                  )}
                  {onOpenProjectFiles && (
                    <button
                      type="button"
                      aria-label={t("sidebar.project.files")}
                      title={t("sidebar.project.files")}
                      onClick={() => onOpenProjectFiles(node.id)}
                      className={actionButton}
                    >
                      <ListTree size={14} strokeWidth={1.5} aria-hidden />
                    </button>
                  )}
                  {onNewTaskInProject && (
                    <button
                      type="button"
                      aria-label={t("sidebar.project.newTask")}
                      title={t("sidebar.project.newTask")}
                      onClick={() => onNewTaskInProject(node.id)}
                      className={actionButton}
                    >
                      <MessageSquarePlus size={14} strokeWidth={1.5} aria-hidden />
                    </button>
                  )}
                </span>
              )}
            </span>
          )}
        </div>
        {!isCollapsed && (
          <div className="flex flex-col pl-2">
            {node.sessions.length === 0 ? (
              <p className="py-2 pl-(--layout-sidebar-indent) text-(length:--font-size-body) text-(--color-text-tertiary)">
                {t("sidebar.noTasks")}
              </p>
            ) : (
              <>
                <ul>{slice.rows.map(renderSession)}</ul>
                {slice.showMore && (
                  <button
                    type="button"
                    onClick={() =>
                      setExpandedProjects((current) => new Set([...current, node.id]))
                    }
                    className="h-(--layout-sidebar-row-height) text-left text-(length:--font-size-small) text-(--color-text-secondary) transition-colors duration-(--duration-quick) hover:text-(--color-foreground) motion-reduce:transition-none"
                    style={{ marginLeft: "var(--layout-sidebar-indent)" }}
                  >
                    {t("sidebar.showMore")}
                  </button>
                )}
              </>
            )}
          </div>
        )}
      </section>
    );
  };

  return (
    <div className="flex flex-col gap-3">
      {pinnedSessions.length > 0 && (
        <SidebarSection title={t("sidebar.pinned.title")} bare>
          <ul className="flex flex-col pl-2">{pinnedSessions.map(renderSession)}</ul>
        </SidebarSection>
      )}
      {projectNodes.length > 0 && (
        <SidebarSection
          title={t("sidebar.group.projects")}
          actions={
            <>
              <button
                type="button"
                aria-label={allCollapsed ? t("sidebar.expandAll") : t("sidebar.collapseAll")}
                title={allCollapsed ? t("sidebar.expandAll") : t("sidebar.collapseAll")}
                onClick={onToggleCollapseAll}
                className="grid size-(--layout-sidebar-icon-btn) place-items-center rounded-(--radius-control-sm) text-(--color-text-secondary) transition-colors duration-(--duration-quick) hover:bg-(--color-row-hover) hover:text-(--color-foreground) motion-reduce:transition-none"
              >
                {allCollapsed ? <Expand size={14} strokeWidth={1.5} aria-hidden /> : <Shrink size={14} strokeWidth={1.5} aria-hidden />}
              </button>
              {onNewProject && (
                <button
                  type="button"
                  aria-label={t("sidebar.group.newProject")}
                  title={t("sidebar.group.newProject")}
                  onClick={onNewProject}
                  className="grid size-(--layout-sidebar-icon-btn) place-items-center rounded-(--radius-control-sm) text-(--color-text-secondary) transition-colors duration-(--duration-quick) hover:bg-(--color-row-hover) hover:text-(--color-foreground) motion-reduce:transition-none"
                >
                  <Plus size={14} strokeWidth={1.5} aria-hidden />
                </button>
              )}
            </>
          }
        >
          {projectNodes.map(renderProject)}
        </SidebarSection>
      )}
      {taskSessions.length > 0 && (
        <SidebarSection
          title={t("sidebar.noProject")}
          actions={
            <button
              type="button"
              aria-label={t("sidebar.group.newSession")}
              title={t("sidebar.group.newSession")}
              onClick={onNewSession}
              className="grid size-(--layout-sidebar-icon-btn) place-items-center rounded-(--radius-control-sm) text-(--color-text-secondary) transition-colors duration-(--duration-quick) hover:bg-(--color-row-hover) hover:text-(--color-foreground) motion-reduce:transition-none"
            >
              <MessageSquarePlus size={14} strokeWidth={1.5} aria-hidden />
            </button>
          }
        >
          {!collapsed.has(GROUP_ID_TASKS) && (
            <ul className="flex flex-col pl-2">{taskSessions.map(renderSession)}</ul>
          )}
        </SidebarSection>
      )}
    </div>
  );
}

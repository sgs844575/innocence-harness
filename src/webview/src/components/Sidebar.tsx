import { useEffect, useMemo, useState, type ReactNode } from "react";
import { Settings } from "lucide-react";
import logoUrl from "../../../../logo.svg";
import type { Session } from "../../../shared/ipc";
import type { SidebarGroup } from "../../../shared/sidebarIpc";
import { buildProjectTree, pinnedFirst } from "../state/sidebarTree";
import { loadUiState, patchUiState } from "../state/uiState";
import { FileExplorer } from "./FileExplorer";
import { SessionRow } from "./SessionRow";
import { GROUP_ID_TASKS, SidebarProjectTree } from "./SidebarProjectTree";
import { GroupsView, type GroupActions } from "./sidebar/GroupsView";
import { SidebarListHeader, type SidebarLayout, type SidebarSort } from "./sidebar/SidebarListHeader";
import { SidebarArchivedList, SidebarEmpty } from "./sidebar/SidebarSection";
import { SidebarNav } from "./sidebar/SidebarNav";
import { useSidebarAgents, type SidebarAgentProps } from "./sidebar/SidebarAgents";

export type SidebarView = "groups" | "projects";

interface Props extends SidebarAgentProps {
  t: (key: string) => string;
  pendingEntry?: ReactNode;
  sessions: Session[];
  activeId: string | null;
  /** 流式中的会话 id 集合（运行态图标）。 */
  runningIds?: ReadonlySet<string>;
  archived: Readonly<Record<string, boolean>>;
  /** 置顶标记；按项目视图剥离到全局已置顶分区。 */
  pinned?: Readonly<Record<string, boolean>>;
  unread?: Readonly<Record<string, boolean>>;
  groups?: readonly SidebarGroup[];
  onSelect: (id: string) => void;
  onNew: () => void;
  onDelete: (id: string) => void;
  onArchive: (id: string) => void;
  onRestore: (id: string) => void;
  onOpenSettings: () => void;
  onSearch: () => void;
  onAutomation: () => void;
  onWorkbench: () => void;
  onNewProject?: () => void;
  onNewTaskInProject?: (root: string) => void;
  onOpenProjectFile?: (root: string, relPath: string) => void;
  onRevealProject?: (root: string) => void;
  groupActions?: GroupActions;
  /** 项目根 → 未提交增删数；缺省时不渲染徽标或会话行增删数。 */
  changesByRoot?: Readonly<Record<string, { additions: number; deletions: number } | undefined>>;
}

export function Sidebar({
  t,
  pendingEntry,
  sessions,
  activeId,
  runningIds,
  subagentRows,
  selectedSubagent,
  onOpenSubagent,
  archived,
  pinned = {},
  unread = {},
  groups = [],
  onSelect,
  onNew,
  onDelete,
  onArchive,
  onRestore,
  onOpenSettings,
  onSearch,
  onAutomation,
  onWorkbench,
  onNewProject,
  onNewTaskInProject,
  onOpenProjectFile,
  onRevealProject,
  groupActions,
  changesByRoot,
}: Props): React.JSX.Element {
  const [view, setView] = useState<SidebarView>(() => loadUiState().sidebarView);
  const [layout, setLayout] = useState<SidebarLayout>(() => loadUiState().sidebarLayout);
  const [sort, setSort] = useState<SidebarSort>(() => loadUiState().sidebarSort);
  const [archivedOpen, setArchivedOpen] = useState(() => loadUiState().sidebarArchivedOpen);
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(new Set());
  const [filesRoot, setFilesRoot] = useState<string | null>(null);
  const agents = useSidebarAgents({ subagentRows, selectedSubagent, onOpenSubagent });

  useEffect(() => {
    patchUiState({
      sidebarView: view,
      sidebarLayout: layout,
      sidebarSort: sort,
      sidebarArchivedOpen: archivedOpen,
    });
  }, [view, layout, sort, archivedOpen]);

  const sorted = useMemo(
    () =>
      [...sessions].sort((a, b) =>
        sort === "updated" ? b.updatedAt - a.updatedAt : b.createdAt - a.createdAt,
      ),
    [sessions, sort],
  );
  const ordered = useMemo(() => pinnedFirst(sorted, pinned), [sorted, pinned]);
  const timelineSessions = useMemo(
    () => ordered.filter((session) => archived[session.id] !== true),
    [ordered, archived],
  );
  const visibleSessions = useMemo(
    () => sorted.filter((session) => archived[session.id] !== true),
    [sorted, archived],
  );
  const tree = useMemo(
    () => buildProjectTree(visibleSessions, {}, t("sidebar.noProject"), pinned),
    [visibleSessions, t, pinned],
  );

  const allSectionIds = useMemo(() => {
    if (view !== "projects" || layout !== "tree") return [];
    const ids = tree.filter((node) => node.id !== "").map((node) => node.id);
    if (tree.some((node) => node.id === "")) ids.push(GROUP_ID_TASKS);
    return ids;
  }, [view, layout, tree]);
  const allCollapsed = allSectionIds.length > 0 && allSectionIds.every((id) => collapsed.has(id));
  const toggleCollapsed = (id: string) =>
    setCollapsed((current) => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  const toggleCollapseAll = () =>
    setCollapsed((current) => {
      const every = allSectionIds.length > 0 && allSectionIds.every((id) => current.has(id));
      return every ? new Set<string>() : new Set(allSectionIds);
    });

  return (
    <aside
      data-testid="full-sidebar"
      aria-label={t("sidebar.label")}
      className="flex h-full w-full flex-col overflow-hidden bg-(--color-sidebar)"
    >
      <SidebarNav t={t} onNew={onNew} pendingEntry={pendingEntry} onAutomation={onAutomation} onWorkbench={onWorkbench} />

      <div className="flex min-h-0 flex-1 flex-col border-t border-(--color-hairline) pt-2">
        <SidebarListHeader
          t={t}
          view={view}
          layout={layout}
          sort={sort}
          archivedOpen={archivedOpen}
          onSearch={onSearch}
          onViewChange={(nextView, nextLayout) => {
            setView(nextView);
            setLayout(nextLayout);
          }}
          onSortChange={setSort}
          onArchivedChange={setArchivedOpen}
        />
        {filesRoot !== null ? (
          <FileExplorer
            t={t}
            root={filesRoot}
            onBack={() => setFilesRoot(null)}
            onOpenFile={(rel) => onOpenProjectFile?.(filesRoot, rel)}
          />
        ) : (
          <div className="relative min-h-0 flex-1">
            <div className="scrollbar-thin h-full overflow-x-hidden overflow-y-auto px-2 pt-1">
              {archivedOpen ? (
                <SidebarArchivedList
                  t={t}
                  sessions={sessions}
                  archived={archived}
                  onSelect={onSelect}
                  onRestore={onRestore}
                  onDelete={onDelete}
                />
              ) : sessions.length === 0 ? (
                <SidebarEmpty t={t} onOpenProject={onNewProject} />
              ) : view === "groups" ? (
                <GroupsView
                  t={t}
                  groups={groups}
                  sessions={ordered}
                  archived={archived}
                  pinned={pinned}
                  unread={unread}
                  activeId={activeId}
                  runningIds={runningIds}
                  agents={agents}
                  changesByRoot={changesByRoot}
                  collapsed={collapsed}
                  onToggleCollapsed={toggleCollapsed}
                  onSelect={onSelect}
                  onArchive={onArchive}
                  groupActions={groupActions}
                />
              ) : layout === "timeline" ? (
                <ul className="flex flex-col">
                  {timelineSessions.map((session) => {
                    const root = session.workspaceRoot?.trim() ?? "";
                    return (
                      <SessionRow
                        key={session.id}
                        t={t}
                        session={session}
                        active={session.id === activeId}
                        running={runningIds?.has(session.id) === true}
                        agents={agents.get(session.id)}
                        pinned={pinned[session.id] === true}
                        unread={unread[session.id] === true}
                        changes={session.id === activeId ? changesByRoot?.[root] : undefined}
                        onSelect={onSelect}
                        onArchive={onArchive}
                        archiveLabel={t("sidebar.archive")}
                      />
                    );
                  })}
                  {timelineSessions.length === 0 && (
                    <li className="px-2 py-3 text-center text-(--color-muted)">{t("sidebar.empty")}</li>
                  )}
                </ul>
              ) : tree.length === 0 ? (
                <div className="px-2 py-3 text-center text-(--color-muted)">{t("sidebar.empty")}</div>
              ) : (
                <SidebarProjectTree
                  t={t}
                  tree={tree}
                  sessions={visibleSessions}
                  sort={sort}
                  activeId={activeId}
                  runningIds={runningIds}
                  agents={agents}
                  pinned={pinned}
                  unread={unread}
                  changesByRoot={changesByRoot}
                  collapsed={collapsed}
                  allCollapsed={allCollapsed}
                  onToggleCollapsed={toggleCollapsed}
                  onToggleCollapseAll={toggleCollapseAll}
                  onSelect={onSelect}
                  onArchive={onArchive}
                  onNewSession={onNew}
                  onNewProject={onNewProject}
                  onNewTaskInProject={onNewTaskInProject}
                  onOpenProjectFiles={onOpenProjectFile ? (root) => setFilesRoot(root) : undefined}
                  onRevealProject={onRevealProject}
                />
              )}
            </div>
            <div
              aria-hidden
              className="pointer-events-none absolute inset-x-0 bottom-0 h-3"
              style={{
                background:
                  "linear-gradient(to top, var(--color-sidebar), rgb(from var(--color-sidebar) r g b / 0))",
              }}
            />
          </div>
        )}
      </div>

      <footer className="flex shrink-0 items-center gap-(--layout-sidebar-footer-gap) px-4 pt-2 pb-4">
        <div className="grid size-8 shrink-0 place-items-center overflow-hidden rounded-full bg-(--color-background)">
          <img src={logoUrl} alt="" className="size-5 rounded-(--space-1)" />
        </div>
        <div className="flex min-w-0 flex-1 flex-col leading-(--line-height-meta)">
          <span className="truncate text-(length:--font-size-body) font-(--font-weight-emphasis) text-(--color-foreground)">
            {t("user.you")}
          </span>
          <span className="truncate text-(length:--font-size-meta) text-(--color-faint)">{t("sidebar.localMode")}</span>
        </div>
        <span aria-label={t("status.ok")} title={t("status.ok")} className="size-2 shrink-0 rounded-full bg-(--color-tool-ok)" />
        <button
          type="button"
          onClick={onOpenSettings}
          aria-label={t("sidebar.settings")}
          className="grid size-(--layout-sidebar-icon-btn) shrink-0 place-items-center rounded-(--radius-control-sm) text-(--color-text-secondary) transition-colors duration-(--duration-quick) hover:bg-(--color-row-hover) hover:text-(--color-foreground) motion-reduce:transition-none"
        >
          <Settings size={16} strokeWidth={1.5} aria-hidden />
        </button>
      </footer>
    </aside>
  );
}

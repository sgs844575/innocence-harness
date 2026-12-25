import { ArchiveRestore, Folder, FolderOpen, Trash2 } from "lucide-react";
import type { Session } from "../../../../shared/ipc";
import { relativeTime } from "../../lib/time";
import { projectName } from "../../state/useSessions";

/** 项目 / 任务 / 分组 / 已置顶共用的分区标题与动作槽。 */
export function SidebarSection({
  title,
  actions,
  children,
  bare = false,
  className = "",
}: {
  title: string;
  actions?: React.ReactNode;
  children?: React.ReactNode;
  /** 已置顶标题采用更紧凑的上下内边距。 */
  bare?: boolean;
  className?: string;
}): React.JSX.Element {
  return (
    <section className={`flex min-w-0 flex-col ${className}`.trim()}>
      <div
        className={`flex shrink-0 items-center gap-(--layout-list-gap) pr-(--layout-row-padding-end) pl-2 ${
          bare ? "py-1" : "h-(--layout-sidebar-section-height)"
        }`}
      >
        <h3 className="min-w-0 flex-1 truncate px-(--layout-row-padding-inline) text-(length:--font-size-body) font-(--font-weight-medium) text-(--color-text-tertiary)">
          {title}
        </h3>
        {actions}
      </div>
      {children}
    </section>
  );
}

/** 完全没有会话时的侧栏引导块。 */
export function SidebarEmpty({
  t,
  onOpenProject,
}: {
  t: (key: string) => string;
  onOpenProject?: () => void;
}): React.JSX.Element {
  return (
    <div className="mx-2 flex min-h-(--layout-card-min-height) flex-col items-center justify-center rounded-(--radius-card) border border-dashed border-(--color-border) px-4 py-6 text-center">
      <div className="mb-3 grid size-10 place-items-center rounded-(--radius-pop) bg-(--color-surface) text-(--color-muted)">
        <FolderOpen size={20} strokeWidth={1.5} aria-hidden />
      </div>
      <p className="m-0 max-w-[30ch] text-(length:--font-size-small) text-(--color-muted) text-wrap-balance">
        {t("sidebar.emptyLanding.guide")}
      </p>
      <button
        type="button"
        onClick={() => onOpenProject?.()}
        className="mt-4 inline-flex h-(--layout-control-height) items-center gap-2 rounded-(--radius-pill) border border-(--color-border) bg-(--color-raised) px-3 text-(length:--font-size-small) font-(--font-weight-emphasis) text-(--color-foreground-strong) transition-colors duration-(--duration-quick) hover:border-(--color-border-hover) hover:bg-(--color-hover) motion-reduce:transition-none"
      >
        <Folder size={16} strokeWidth={1.5} aria-hidden />
        {t("project.open")}
      </button>
    </div>
  );
}

/** 归档整列表：标题 + 相对时间 / 项目名 + 恢复/删除。 */
export function SidebarArchivedList({
  t,
  sessions,
  archived,
  onSelect,
  onRestore,
  onDelete,
}: {
  t: (key: string) => string;
  sessions: Session[];
  archived: Readonly<Record<string, boolean>>;
  onSelect: (id: string) => void;
  onRestore: (id: string) => void;
  onDelete: (id: string) => void;
}): React.JSX.Element {
  const list = sessions.filter((session) => archived[session.id] === true);
  if (list.length === 0) {
    return <div className="px-2 py-3 text-center text-(--color-muted)">{t("sidebar.empty")}</div>;
  }
  return (
    <ul className="flex flex-col gap-1">
      {list.map((session) => {
        const root = session.workspaceRoot?.trim() ?? "";
        return (
          <li key={session.id} className="rounded-(--radius-row) px-1.5 py-1.5 transition-colors duration-(--duration-quick) hover:bg-(--color-row-hover) motion-reduce:transition-none">
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => onSelect(session.id)}
                title={session.title}
                className="min-w-0 flex-1 truncate text-left text-(--color-foreground)"
              >
                {session.title}
              </button>
              <time
                className="shrink-0 text-(length:--font-size-meta) tabular-nums text-(--color-text-tertiary)"
                dateTime={new Date(session.updatedAt).toISOString()}
              >
                {relativeTime(t, session.updatedAt)}
              </time>
            </div>
            <div className="mt-1 flex items-center gap-1.5">
              <Folder size={12} strokeWidth={1.5} className="shrink-0 text-(--color-faint)" aria-hidden />
              <span className="min-w-0 flex-1 truncate text-(--color-muted)">
                {root === "" ? t("sidebar.noProject") : projectName(root)}
              </span>
              <button
                type="button"
                aria-label={t("sidebar.restore")}
                title={t("sidebar.restore")}
                onClick={() => onRestore(session.id)}
                className="grid size-(--layout-sidebar-icon-btn) place-items-center rounded-(--radius-control-sm) text-(--color-muted) hover:text-(--color-foreground)"
              >
                <ArchiveRestore size={13} strokeWidth={1.5} aria-hidden />
              </button>
              <button
                type="button"
                aria-label={t("sidebar.delete")}
                title={t("sidebar.delete")}
                onClick={() => onDelete(session.id)}
                className="grid size-(--layout-sidebar-icon-btn) place-items-center rounded-(--radius-control-sm) text-(--color-muted) hover:text-(--color-tool-err)"
              >
                <Trash2 size={13} strokeWidth={1.5} aria-hidden />
              </button>
            </div>
          </li>
        );
      })}
    </ul>
  );
}

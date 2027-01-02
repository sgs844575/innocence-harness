import { useShortcuts } from "../../state/shortcuts";
import { useState } from "react";
import {
  Archive,
  Check,
  CirclePlus,
  Clock,
  Folder,
  Hash,
  ListFilter,
  Search,
  type LucideIcon,
} from "lucide-react";
import { Popover } from "../ui/Popover";

export type SidebarLayout = "tree" | "timeline";
export type SidebarSort = "updated" | "created";

function MenuItem({
  icon: Icon,
  selected,
  onClick,
  children,
}: {
  icon: LucideIcon;
  selected: boolean;
  onClick: () => void;
  children: React.ReactNode;
}): React.JSX.Element {
  return (
    <button
      type="button"
      aria-pressed={selected}
      onClick={onClick}
      className="flex h-(--layout-control-height) w-full min-w-0 items-center gap-2 rounded-(--radius-row) px-2 text-left text-(length:--font-size-small) whitespace-nowrap text-(--color-foreground) transition-colors duration-(--duration-quick) hover:bg-(--color-hover) motion-reduce:transition-none"
    >
      <Icon size={16} strokeWidth={1.5} className="shrink-0 text-(--color-text-secondary)" aria-hidden />
      <span className="min-w-0 flex-1 truncate">{children}</span>
      {selected && <Check size={14} strokeWidth={1.5} className="ml-auto shrink-0 text-(--color-foreground)" aria-hidden />}
    </button>
  );
}

/** 任务列表头：会话搜索 + 视图/排序/归档合并菜单。 */
export function SidebarListHeader({
  t,
  view,
  layout,
  sort,
  archivedOpen,
  onSearch,
  onViewChange,
  onSortChange,
  onArchivedChange,
}: {
  t: (key: string) => string;
  view: "projects" | "groups";
  layout: SidebarLayout;
  sort: SidebarSort;
  archivedOpen: boolean;
  onSearch: () => void;
  onViewChange: (view: "projects" | "groups", layout: SidebarLayout) => void;
  onSortChange: (sort: SidebarSort) => void;
  onArchivedChange: (open: boolean) => void;
}): React.JSX.Element {
  const shortcuts = useShortcuts();
  const [open, setOpen] = useState(false);
  const select = (action: () => void): void => {
    action();
    setOpen(false);
  };
  const groupTitle = "px-2 py-1 text-(length:--font-size-meta) font-(--font-weight-emphasis) text-(--color-text-tertiary)";
  const separator = "mx-1 my-1 h-px bg-(--color-hairline)";

  return (
    <div className="flex h-(--layout-sidebar-row-height) shrink-0 items-center gap-(--layout-list-gap) px-4 pb-2">
      <span className="min-w-0 flex-1 truncate px-2 text-(length:--font-size-small) font-(--font-weight-medium) text-(--color-text-secondary)">
        {t("sidebar.list.title")}
      </span>
      <button
        type="button"
        onClick={onSearch}
        aria-label={t("sidebar.nav.search")}
        title={`${t("sidebar.nav.search")} (${shortcuts.label("search")})`}
        className="grid size-(--layout-sidebar-icon-btn) shrink-0 place-items-center rounded-(--radius-control-sm) text-(--color-text-secondary) transition-colors duration-(--duration-quick) hover:bg-(--color-row-hover) hover:text-(--color-foreground) motion-reduce:transition-none"
      >
        <Search size={14} strokeWidth={1.5} aria-hidden />
      </button>
      <Popover
        open={open}
        onOpenChange={setOpen}
        side="bottom"
        align="end"
        contentClassName="w-(--layout-menu-width) p-1"
        trigger={
          <button
            type="button"
            aria-label={t("sidebar.view")}
            title={t("sidebar.view")}
            className="grid size-(--layout-sidebar-icon-btn) shrink-0 place-items-center rounded-(--radius-control-sm) text-(--color-text-secondary) transition-colors duration-(--duration-quick) hover:bg-(--color-row-hover) hover:text-(--color-foreground) motion-reduce:transition-none"
          >
            <ListFilter size={14} strokeWidth={1.5} aria-hidden />
          </button>
        }
      >
        <div className={groupTitle}>{t("sidebar.view")}</div>
        <MenuItem
          icon={Folder}
          selected={view === "projects" && layout === "tree"}
          onClick={() => select(() => onViewChange("projects", "tree"))}
        >
          {t("sidebar.view.tree")}
        </MenuItem>
        <MenuItem
          icon={Hash}
          selected={view === "groups"}
          onClick={() => select(() => onViewChange("groups", layout))}
        >
          {t("sidebar.view.byGroup")}
        </MenuItem>
        <MenuItem
          icon={Clock}
          selected={view === "projects" && layout === "timeline"}
          onClick={() => select(() => onViewChange("projects", "timeline"))}
        >
          {t("sidebar.view.timeline")}
        </MenuItem>
        <div className={separator} role="separator" />
        <div className={groupTitle}>{t("sidebar.sort")}</div>
        <MenuItem
          icon={Clock}
          selected={sort === "updated"}
          onClick={() => select(() => onSortChange("updated"))}
        >
          {t("sidebar.sort.updated")}
        </MenuItem>
        <MenuItem
          icon={CirclePlus}
          selected={sort === "created"}
          onClick={() => select(() => onSortChange("created"))}
        >
          {t("sidebar.sort.created")}
        </MenuItem>
        <div className={separator} role="separator" />
        <MenuItem
          icon={Archive}
          selected={archivedOpen}
          onClick={() => select(() => onArchivedChange(!archivedOpen))}
        >
          {t("sidebar.archived")}
        </MenuItem>
      </Popover>
    </div>
  );
}

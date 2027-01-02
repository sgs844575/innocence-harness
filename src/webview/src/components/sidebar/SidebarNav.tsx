import { useShortcuts } from "../../state/shortcuts";
import { CalendarClock, LayoutDashboard, MessageSquarePlus } from "lucide-react";
import { Fragment, type ReactNode } from "react";

/** 需要手动处理的请求放在新建之后，未接入时保留原导航。 */
export function SidebarNav({
  t,
  pendingEntry,
  onNew,
  onAutomation,
  onWorkbench,
}: {
  t: (key: string) => string;
  pendingEntry?: ReactNode;
  onNew: () => void;
  onAutomation: () => void;
  onWorkbench: () => void;
}): React.JSX.Element {
  const shortcuts = useShortcuts();
  const items: readonly {
    icon: typeof MessageSquarePlus;
    key: string;
    action: () => void;
    kbd?: string;
  }[] = [
    { icon: MessageSquarePlus, key: "sidebar.nav.newChat", action: onNew, kbd: shortcuts.label("newTask") },
    { icon: CalendarClock, key: "sidebar.nav.automation", action: onAutomation },
    { icon: LayoutDashboard, key: "sidebar.nav.workbench", action: onWorkbench },
  ];

  return (
    <nav className="flex shrink-0 flex-col gap-(--layout-list-gap) p-2">
      {items.map(({ icon: Icon, key, action, kbd }) => (
        <Fragment key={key}>
          <button
            type="button"
            onClick={action}
            title={kbd ? `${t(key)} (${kbd})` : t(key)}
            className="flex h-(--layout-sidebar-row-height) min-w-0 items-center gap-2 rounded-(--radius-row) px-(--layout-row-padding-inline) text-left text-(length:--font-size-body) whitespace-nowrap text-(--color-foreground) transition-colors duration-(--duration-quick) ease-(--ease-smooth-out) hover:bg-(--color-row-hover) motion-reduce:transition-none"
          >
            <Icon size={16} strokeWidth={1.5} className="shrink-0 text-(--color-muted)" aria-hidden />
            <span className="min-w-0 flex-1 truncate">{t(key)}</span>
            {kbd && (
              <kbd
                aria-hidden
                className="ml-auto font-sans text-(length:--font-size-kbd) font-(--font-weight-regular) tracking-(--tracking-kbd) text-(--color-text-secondary)"
              >
                {kbd}
              </kbd>
            )}
          </button>
          {key === "sidebar.nav.newChat" && pendingEntry}
        </Fragment>
      ))}
    </nav>
  );
}

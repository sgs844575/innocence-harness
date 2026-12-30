import { PanelLeftClose } from "lucide-react";
import logoUrl from "../../../../../logo.svg";
import "./drawers.css";

export function SidebarDrawerHeader({ t, dismiss }: { t: (key: string) => string; dismiss: () => void }) {
  return <div className="flex h-(--layout-titlebar-height) shrink-0 items-center justify-between pr-3 pl-4">
    <img src={logoUrl} alt="" className="size-5 rounded-(--space-1)" />
    <button type="button" data-testid="sidebar-drawer-close" onClick={dismiss}
      aria-label={t("sidebar.close")} title={t("sidebar.close")}
      className="grid size-7 place-items-center rounded-(--radius-row) text-(--color-text-secondary) transition-colors duration-(--duration-quick) hover:bg-(--color-row-hover) hover:text-(--color-foreground) motion-reduce:transition-none">
      <PanelLeftClose size={16} strokeWidth={1.5} aria-hidden />
    </button>
  </div>;
}

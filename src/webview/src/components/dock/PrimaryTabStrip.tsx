import { useState } from "react";
import * as RadixPopover from "@radix-ui/react-popover";
import { Bot, FileDiff, Globe, ListChecks, MessagesSquare, Plus, SquareTerminal, X } from "lucide-react";
import { PRIMARY_DOCK_TABS, type DockTabKind, type PrimaryDockTab } from "../../state/dockTabs";
import { ink } from "./RunPresentation";

const icons = { review: FileDiff, todo: ListChecks, subagents: Bot, terminal: SquareTerminal };

export const primaryLabel = (t: (key: string) => string, kind: PrimaryDockTab): string =>
  kind === "review" ? t("capsule.changes") : kind === "todo" ? t("capsule.process") : kind === "subagents" ? t("subagent.agents") : t("dock.tile.terminal");

export function PrimaryTabStrip({
  t,
  active,
  badges,
  onActivate,
  onNewTab,
  onCloseDock,
  onShowHome,
}: {
  t: (key: string) => string;
  active: PrimaryDockTab | null;
  badges: Partial<Record<PrimaryDockTab, number>>;
  onActivate: (kind: PrimaryDockTab) => void;
  onNewTab: (kind: DockTabKind) => void;
  onCloseDock?: () => void;
  onShowHome?: () => void;
}): React.JSX.Element {
  const [newOpen, setNewOpen] = useState(false);
  const compact = active === "subagents";
  const unavailable = t("dock.tile.unavailable");
  return (
    <div className={"flex shrink-0 items-center border-b border-(--color-hairline) " + (compact ? "h-10 pr-6 pl-2" : "h-12 px-1.5")}>
      <div role="tablist" aria-label={t("dock.tabs.aria")} className="flex min-w-0 max-w-(--layout-dock-width) flex-1 items-center overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
        {PRIMARY_DOCK_TABS.map((kind) => {
          const badge = badges[kind] ?? 0;
          const Icon = icons[kind];
          return (
            <button
              key={kind}
              type="button"
              role="tab"
              data-testid={kind === "subagents" ? "subagent-tab" : undefined}
              title={primaryLabel(t, kind)}
              aria-selected={active === kind}
              onClick={() => onActivate(kind)}
              className={`flex h-7 min-w-max flex-auto items-center justify-center rounded-(--radius-control) whitespace-nowrap transition-colors duration-(--duration-quick) focus-visible:-outline-offset-2 motion-reduce:transition-none ${
                compact ? "gap-1 px-1 text-(length:--font-size-meta)" : "gap-0.5 px-0.5 text-(length:--font-size-small)"
              } ${
                active === kind ? "bg-(--color-selected) text-(--color-foreground-strong) font-(--font-weight-emphasis)" : "text-(--color-muted) hover:bg-(--color-hover) hover:text-(--color-foreground)"
              }`}
            >
              {compact && <Icon size={kind === "subagents" ? 16 : 15} strokeWidth={1.5} aria-hidden />}
              <span className={compact && kind === "terminal" ? "sr-only" : undefined}>{primaryLabel(t, kind)}</span>
              {badge > 0 && (
                <span className={"grid min-w-4 place-items-center px-1 font-mono text-(length:--font-size-meta) leading-4 font-normal " + (compact
                  ? "rounded-(--radius-control-sm) bg-[color-mix(in_srgb,var(--color-accent)_10%,transparent)] " + ink
                  : "rounded-full bg-(--color-accent) text-(--color-background)")}>
                  {badge}
                </span>
              )}
            </button>
          );
        })}
      </div>
      <RadixPopover.Root open={newOpen} onOpenChange={setNewOpen}>
        <RadixPopover.Trigger asChild>
          <button
            type="button"
            aria-label={t("dock.home.title")}
            title={t("dock.home.title")}
            aria-expanded={newOpen}
            className="ml-auto grid size-7 shrink-0 place-items-center rounded-(--radius-control) text-(--color-muted) hover:bg-(--color-hover) hover:text-(--color-foreground)"
          >
            <Plus size={15} strokeWidth={1.5} aria-hidden />
          </button>
        </RadixPopover.Trigger>
        <RadixPopover.Portal>
          <RadixPopover.Content align="end" side="bottom" sideOffset={6} className="dropdown-in z-50 w-[200px] rounded-(--radius-pop) border border-(--color-border) bg-(--color-popup) p-1.5 shadow-(--shadow-pop)">
            {([
              { kind: "home" as const, icon: Plus, label: t("dock.home.title") },
              { kind: "aux" as const, icon: MessagesSquare, label: t("dock.tile.chat") },
              { kind: "browser" as const, icon: Globe, label: t("dock.tile.browser") },
            ] as const).map(({ kind, icon: Icon, label }) => (
              <button
                key={kind}
                type="button"
                disabled={kind === "home" && !onShowHome}
                aria-description={kind === "home" && !onShowHome ? unavailable : undefined}
                onClick={() => {
                  if (kind === "home") onShowHome?.();
                  else onNewTab(kind);
                  setNewOpen(false);
                }}
                className="flex w-full items-center gap-2 rounded-md px-2.5 py-2 text-left text-[13px] text-(--color-foreground) hover:bg-(--color-hover) disabled:cursor-not-allowed disabled:opacity-45 disabled:hover:bg-transparent"
              >
                <Icon size={15} strokeWidth={1.5} className="text-(--color-muted)" aria-hidden />
                {label}
              </button>
            ))}
          </RadixPopover.Content>
        </RadixPopover.Portal>
      </RadixPopover.Root>
      <button
        type="button"
        data-testid="right-dock-close"
        onClick={onCloseDock}
        disabled={!onCloseDock}
        aria-label={t("dock.close")}
        title={t("dock.close")}
        aria-description={onCloseDock ? undefined : unavailable}
        className="grid size-7 shrink-0 place-items-center rounded-(--radius-control) text-(--color-muted) hover:bg-(--color-hover) hover:text-(--color-foreground) disabled:cursor-not-allowed disabled:opacity-45"
      >
        <X size={15} strokeWidth={1.5} aria-hidden />
      </button>
    </div>
  );
}

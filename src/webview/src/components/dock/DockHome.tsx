import { useEffect, useState } from "react";
import { ArrowLeft, Bot, FileSearch, Globe, MessagesSquare, Puzzle, SquareTerminal } from "lucide-react";
import type { DockTabKind } from "../../state/dockTabs";
import { usePluginClients } from "../../state/pluginClients";
import { PluginContent } from "../PluginBoundary";

const tiles = [
  { kind: "aux", icon: MessagesSquare, label: "dock.tile.chat" },
  { kind: "subagents", icon: Bot, label: "dock.subagents" },
  { kind: "review", icon: FileSearch, label: "dock.tile.review" },
  { kind: "terminal", icon: SquareTerminal, label: "dock.tile.terminal" },
  { kind: "browser", icon: Globe, label: "dock.tile.browser" },
] as const;

export function DockHome({ t, onNewTab }: { t: (key: string) => string; onNewTab: (kind: DockTabKind) => void }) {
  const { panels } = usePluginClients();
  const [selected, select] = useState<string | null>(null);
  const panel = panels.find((entry) => entry.key === selected);
  useEffect(() => {
    if (!panel) select(null);
  }, [panel]);

  if (panel) {
    return (
      <div role="tabpanel" aria-label={t(panel.labelKey)} className="scrollbar-thin min-h-0 flex-1 overflow-auto p-4">
        <button type="button" aria-label={t("dock.back")} onClick={() => select(null)}
          className="mb-4 flex max-w-full items-center gap-2 rounded-(--radius-control-sm) px-2 py-1.5 text-(--color-foreground) hover:bg-(--color-hover)">
          <ArrowLeft size={16} strokeWidth={1.4} className="shrink-0" aria-hidden />
          <span className="truncate">{t(panel.labelKey)}</span>
        </button>
        <PluginContent key={panel.key} t={t} render={panel.render} />
      </div>
    );
  }

  const items = [
    ...tiles.map(({ kind, icon, label }) => ({ key: kind, icon, label, open: () => onNewTab(kind) })),
    ...panels.map(({ key, labelKey }) => ({ key, icon: Puzzle, label: labelKey, open: () => select(key) })),
  ];
  return (
    <div className="scrollbar-thin flex min-h-0 flex-1 flex-col items-center gap-6 overflow-y-auto px-6 py-4">
      <div className="mt-auto text-center">
        <div className="text-[15px] font-semibold text-(--color-foreground-strong)">{t("dock.home.title")}</div>
        <div className="mt-1 text-[13px] text-(--color-faint)">{t("dock.home.subtitle")}</div>
      </div>
      <div className="mb-auto grid w-full grid-cols-2 gap-2.5">
        {items.map(({ key, icon: Icon, label, open }) => (
          <button
            key={key}
            type="button"
            onClick={open}
            className="flex min-w-0 flex-col items-center gap-2 rounded-(--radius-pop) border border-(--color-border) bg-(--color-raised) px-3 py-4 text-[13px] text-(--color-foreground) transition-colors hover:border-(--color-border-hover) hover:bg-(--color-hover)"
          >
            <Icon size={18} strokeWidth={1.4} className="text-(--color-muted)" aria-hidden />
            <span className="max-w-full truncate" title={t(label)}>{t(label)}</span>
          </button>
        ))}
      </div>
    </div>
  );
}

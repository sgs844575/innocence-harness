// 右侧 dock：固定四页签 + 实例 chip 两行结构。无激活实例时展示「打开标签页」首页。
import { useState } from "react";
import * as RadixPopover from "@radix-ui/react-popover";
import { Bot, FileSearch, FileText, Globe, Image, MessagesSquare, Plus, SquareTerminal, X } from "lucide-react";
import { isDocumentPreview } from "../../../shared/ipc";
import type { SubagentRun } from "../state/subagentRuns";
import {
  dockTabTitle,
  PRIMARY_DOCK_TABS,
  type DockTabInstance,
  type DockTabKind,
  type PrimaryDockTab,
} from "../state/dockTabs";
import { isRunning, SubagentsList } from "./dock/SubagentsView";
import { RunConversation } from "./dock/RunConversation";
import { DockHome } from "./dock/DockHome";
import { TodoPanel } from "./dock/TodoPanel";
import { DiffBlock } from "./chat/ToolRow";
import { FileCodeView } from "./chat/FileCodeView";
import { FileImagePreview } from "./chat/FileImagePreview";
import { DocumentPreview, documentIconForName } from "./chat/DocumentPreview";
import type { CodeAppearance } from "./chat/MarkdownView";
import type { ToolGroupingOptions } from "./chat/toolGrouping";
import type { TodoItem, ToolRowModel } from "./chat/toolRows";

export type { DockTabInstance, DockTabKind, PrimaryDockTab } from "../state/dockTabs";

interface Props {
  t: (key: string) => string;
  tabs: DockTabInstance[];
  /** null = 「打开标签页」首页。 */
  activeTabId: string | null;
  onActivateTab: (id: string) => void;
  onCloseTab: (id: string) => void;
  onNewTab: (kind: DockTabKind) => void;
  runs: SubagentRun[];
  selectedChildId?: string | null;
  onSelect?: (childId: string | null) => void;
  onOpenFile?: (row: ToolRowModel) => void;
  subagentsArchive?: boolean;
  onSubagentsArchive?: (open: boolean) => void;
  onCancelRun?: (childId: string) => void;
  /** 最近使用的终端实例；固定「终端」页签据此激活。 */
  activeTerminalId?: string | null;
  /** 固定页签徽标；0 与缺省都隐藏。 */
  badges?: Partial<Record<PrimaryDockTab, number>>;
  /** 进程页数据源（与胶囊浮层同一份 latestTodos）。 */
  todos?: readonly TodoItem[];
  onCloseDock?: () => void;
  /** 「＋」菜单的首页项：回到无激活实例的 DockHome。 */
  onShowHome?: () => void;
  renderAuxTab: (tab: DockTabInstance) => React.ReactNode;
  renderReviewTab: () => React.ReactNode;
  renderTerminalTab: (tab: DockTabInstance) => React.ReactNode;
  renderBrowserTab: (tab: DockTabInstance) => React.ReactNode;
  code?: CodeAppearance;
  grouping?: ToolGroupingOptions;
  onResizeStart?: (event: React.PointerEvent) => void;
}

const primaryLabel = (t: (key: string) => string, kind: PrimaryDockTab): string =>
  kind === "review" ? t("capsule.changes") : kind === "todo" ? t("capsule.process") : kind === "subagents" ? t("capsule.subagents") : t("dock.tile.terminal");

function dockTabIcon(tab: DockTabInstance): typeof Bot {
  if (tab.kind === "subagents") return Bot;
  if (tab.kind === "review" || tab.kind === "todo") return FileSearch;
  if (tab.kind === "file") {
    const ref = tab.file?.previewRef;
    return !ref ? FileText : isDocumentPreview(ref) ? documentIconForName(tab.file!.path) : Image;
  }
  if (tab.kind === "terminal") return SquareTerminal;
  if (tab.kind === "browser") return Globe;
  return MessagesSquare;
}

function DockTabIcon({ tab }: { tab: DockTabInstance }): React.JSX.Element {
  if (tab.kind === "browser" && tab.favicon) return <img src={tab.favicon} alt="" className="size-3.5 shrink-0 rounded-sm" />;
  const Icon = dockTabIcon(tab);
  return <Icon size={14} strokeWidth={1.5} className="shrink-0 text-(--color-muted)" aria-hidden />;
}

function PrimaryTabStrip({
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
  const unavailable = t("dock.tile.unavailable");
  return (
    <div className="flex h-12 shrink-0 items-center border-b border-(--color-hairline) px-1.5">
      <div role="tablist" aria-label={t("dock.tabs.aria")} className="flex min-w-0 max-w-(--layout-dock-width) flex-1 items-center overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
        {PRIMARY_DOCK_TABS.map((kind) => {
          const badge = badges[kind] ?? 0;
          return (
            <button
              key={kind}
              type="button"
              role="tab"
              aria-selected={active === kind}
              onClick={() => onActivate(kind)}
              className={`flex h-7 min-w-max flex-auto items-center justify-center gap-0.5 rounded-(--radius-control) px-0.5 text-(length:--font-size-small) whitespace-nowrap transition-colors focus-visible:-outline-offset-2 ${
                active === kind ? "bg-(--color-selected) text-(--color-foreground-strong)" : "text-(--color-muted) hover:bg-(--color-hover) hover:text-(--color-foreground)"
              }`}
            >
              {primaryLabel(t, kind)}
              {badge > 0 && (
                <span className="grid min-w-4 place-items-center rounded-full bg-(--color-accent) px-0.5 font-mono text-(length:--font-size-meta) leading-4 text-(--color-background)">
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

function InstanceRow({ t, tabs, activeTabId, onActivateTab, onCloseTab }: {
  t: (key: string) => string;
  tabs: DockTabInstance[];
  activeTabId: string | null;
  onActivateTab: (id: string) => void;
  onCloseTab: (id: string) => void;
}): React.JSX.Element | null {
  const instances = tabs.filter((tab) => tab.kind === "aux" || tab.kind === "file" || tab.kind === "browser" || tab.kind === "terminal");
  if (instances.length === 0) return null;
  return (
    <div className="flex h-8 shrink-0 items-center gap-1 overflow-x-auto border-b border-(--color-hairline) px-2 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
      {instances.map((tab) => (
        <div key={tab.id} className={`flex h-7 shrink-0 items-center gap-1 rounded-(--radius-control) pr-1 pl-2 ${tab.id === activeTabId ? "bg-(--color-selected) text-(--color-foreground-strong)" : "text-(--color-muted) hover:bg-(--color-hover)"}`}>
          <button type="button" onClick={() => onActivateTab(tab.id)} className="flex min-w-0 items-center gap-1.5">
            <DockTabIcon tab={tab} />
            <span className="max-w-[120px] truncate text-[13px]">{dockTabTitle(t, tab, tabs)}</span>
          </button>
          <button type="button" onClick={() => onCloseTab(tab.id)} aria-label={t("dock.closeTab")} title={t("dock.closeTab")} className="grid size-5 place-items-center rounded-(--radius-control-sm) text-(--color-faint) hover:bg-(--color-hover) hover:text-(--color-foreground)">
            <X size={12} strokeWidth={1.5} aria-hidden />
          </button>
        </div>
      ))}
    </div>
  );
}

function DockFileView({ t, tab, code }: { t: (key: string) => string; tab: DockTabInstance; code?: CodeAppearance }): React.JSX.Element {
  const file = tab.file;
  const ref = file?.previewRef;
  const name = dockTabTitle(t, tab);
  let body: React.ReactNode;
  if (file?.status || ref === null) {
    const key = file?.status === "loading" ? "sidebar.files.loading"
      : file?.status === "unsupported" ? "tool.fileUnsupported"
      : /\.(?:png|jpe?g|webp|gif)$/i.test(name) ? "tool.imageUnavailable" : "tool.documentUnavailable";
    body = <div role="status" className="text-(--color-faint)">{t(key)}</div>;
  } else if (ref && isDocumentPreview(ref)) {
    body = <DocumentPreview key={ref.key} t={t} previewRef={ref} name={name} />;
  } else if (ref) {
    body = <div className="min-h-0 flex-1 px-3"><FileImagePreview key={ref.key} t={t} imageRef={ref} name={name} /></div>;
  } else if (file?.diff) {
    body = <DiffBlock removed={file.diff.removed} added={file.diff.added} />;
  } else if (file?.originalText) {
    body = <FileCodeView source={file.originalText} filePath={file.path} code={code} numbered={file.numbered === true} />;
  } else {
    body = <div className="text-(--color-faint)">{t("tool.status.empty")}</div>;
  }
  return (
    <div className={`scrollbar-thin min-h-0 min-w-0 flex-1 p-3 ${ref ? "flex flex-col overflow-hidden" : "overflow-y-auto"}`}>
      {file?.path && <div className="mb-2 shrink-0 truncate font-mono text-(length:--font-size-meta) text-(--color-faint) select-all" title={file.path}>{file.path}</div>}
      {body}
    </div>
  );
}

export function RightDock({
  t, tabs, activeTabId, onActivateTab, onCloseTab, onNewTab, runs, selectedChildId, onSelect,
  onOpenFile, subagentsArchive, onSubagentsArchive, onCancelRun, activeTerminalId, badges,
  todos = [], onCloseDock, onShowHome, renderAuxTab, renderReviewTab, renderTerminalTab, renderBrowserTab,
  onResizeStart, code, grouping,
}: Props): React.JSX.Element {
  const [homeKey, resetHome] = useState(0);
  const activeTab = tabs.find((tab) => tab.id === activeTabId) ?? null;
  const activePrimary = activeTab && PRIMARY_DOCK_TABS.includes(activeTab.kind as PrimaryDockTab) ? activeTab.kind as PrimaryDockTab : null;
  const selected = runs.find((run) => run.childId === selectedChildId) ?? null;
  const resolvedBadges: Partial<Record<PrimaryDockTab, number>> = {
    ...badges,
    subagents: badges?.subagents ?? runs.filter(isRunning).length,
  };
  const activatePrimary = (kind: PrimaryDockTab): void => {
    if (kind !== "terminal") {
      onNewTab(kind);
      return;
    }
    const terminal = tabs.find((tab) => tab.id === activeTerminalId && tab.kind === "terminal")
      ?? tabs.filter((tab) => tab.kind === "terminal").sort((a, b) => b.createdAt - a.createdAt)[0];
    if (terminal) onActivateTab(terminal.id);
    else onNewTab("terminal");
  };
  const panel = (kind: PrimaryDockTab, node: React.ReactNode): React.JSX.Element => (
    <div role="tabpanel" aria-label={primaryLabel(t, kind)} className="flex min-h-0 flex-1 flex-col">{node}</div>
  );
  return (
    <aside data-testid="right-dock" className="relative flex h-full w-full flex-col border-l border-(--color-hairline) bg-(--color-panel)"
      onKeyDown={(event) => {
        if (activePrimary !== "review" || !onCloseDock || event.key !== "Escape" || event.defaultPrevented ||
            event.nativeEvent.isComposing || !event.currentTarget.contains(event.target as Node)) return;
        event.preventDefault();
        onCloseDock();
      }}>
      {onResizeStart && (
        <div data-testid="right-dock-resize-handle" role="separator" aria-orientation="vertical" onPointerDown={onResizeStart} className="group absolute inset-y-0 left-0 z-10 w-[5px] cursor-col-resize touch-none">
          <div className="mx-auto h-full w-px transition-colors group-hover:bg-(--color-accent)" />
        </div>
      )}
      <PrimaryTabStrip t={t} active={activePrimary} badges={resolvedBadges} onActivate={activatePrimary} onNewTab={onNewTab} onCloseDock={onCloseDock} onShowHome={onShowHome && (() => { resetHome((key) => key + 1); onShowHome(); })} />
      <InstanceRow t={t} tabs={tabs} activeTabId={activeTabId} onActivateTab={onActivateTab} onCloseTab={onCloseTab} />
      {activeTab === null && <DockHome key={homeKey} t={t} onNewTab={onNewTab} />}
      {activeTab?.kind === "review" && panel("review", renderReviewTab())}
      {activeTab?.kind === "todo" && panel("todo", <TodoPanel t={t} todos={todos} />)}
      {activeTab?.kind === "subagents" && panel("subagents", selected ? (
        <RunConversation t={t} run={selected} onBack={() => onSelect?.(null)} code={code} onOpenFile={onOpenFile} grouping={grouping} />
      ) : (
        <SubagentsList t={t} runs={runs} onOpen={(childId) => onSelect?.(childId)} archive={subagentsArchive} onArchive={onSubagentsArchive} onCancelRun={onCancelRun} />
      ))}
      {activeTab?.kind === "file" && (
        <div role="tabpanel" aria-label={dockTabTitle(t, activeTab, tabs)} className="flex min-h-0 flex-1 flex-col">
          <DockFileView t={t} tab={activeTab} code={code} />
        </div>
      )}
      {tabs.filter((tab) => tab.kind === "aux" || tab.kind === "terminal" || tab.kind === "browser").map((tab) => {
        const active = tab.id === activeTabId;
        const className = active ? "flex min-h-0 flex-1 flex-col" : tab.kind === "browser" ? "pointer-events-none absolute inset-0 invisible" : "hidden";
        return (
          <div key={tab.id} role={active ? "tabpanel" : undefined} aria-label={active ? dockTabTitle(t, tab, tabs) : undefined} className={className}>
            {tab.kind === "aux" ? renderAuxTab(tab) : tab.kind === "terminal" ? renderTerminalTab(tab) : renderBrowserTab(tab)}
          </div>
        );
      })}
    </aside>
  );
}

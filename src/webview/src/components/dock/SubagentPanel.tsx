import { useLayoutEffect, useRef } from "react";
import { ChevronLeft } from "lucide-react";
import type { SubagentSource } from "../../state/subagentIdentity";
import type { SubagentRun } from "../../state/subagentRuns";
import type { CodeAppearance } from "../chat/MarkdownView";
import type { StreamDisplayOptions } from "../chat/toolGrouping";
import type { ToolRowModel } from "../chat/toolRows";
import { RunConversation } from "./RunConversation";
import { SubagentsList } from "./SubagentsView";
import { flatAction, focusRun, subtext, type Translate } from "./RunPresentation";

export interface SubagentPanelProps {
  t: Translate;
  source?: SubagentSource;
  runs: SubagentRun[];
  selected?: SubagentRun;
  onSelect?: (id: string | null) => void;
  onCancelRun?: (id: string) => void;
  onBack: () => void;
  archive?: boolean;
  onArchive?: (open: boolean) => void;
  code?: CodeAppearance;
  stream?: StreamDisplayOptions;
  onOpenFile?: (row: ToolRowModel) => void;
}

export function SubagentPanel({
  t, source, runs, selected, archive, onSelect, onBack, onArchive, onCancelRun, code, onOpenFile, stream,
}: SubagentPanelProps) {
  const panel = useRef<HTMLDivElement>(null);
  const previous = useRef<{ child?: string; archive?: boolean; owner?: string; gone: boolean }>(undefined);
  const focused = useRef<HTMLElement | null>(null);
  const gone = source?.state === "gone";
  const owner = source?.sessionId;
  useLayoutEffect(() => {
    const root = panel.current;
    const last = previous.current;
    previous.current = { child: selected?.childId, archive, owner, gone };
    if (!root || selected) return;
    const home = () => root.closest("aside")?.querySelector<HTMLButtonElement>('[data-testid="subagent-tab"]')?.focus();
    if (gone) {
      if (!last?.gone) root.querySelector<HTMLButtonElement>('[data-testid="subagent-return"]')?.focus();
      return;
    }
    if (last?.child && last.owner === owner) {
      if (!focusRun(root, last.child)) home();
    } else if (archive && (!last?.archive || last.owner !== owner)) {
      root.querySelector<HTMLButtonElement>('[data-testid="subagent-archive-back"]')?.focus();
    } else if (last?.archive && !archive && last.owner === owner) {
      const button = root.querySelector<HTMLButtonElement>('[data-testid="subagent-archive"]');
      if (button) button.focus();
      else home();
    } else if (focused.current && !focused.current.isConnected && document.activeElement === document.body) {
      // 完成时原行会从实况移入归档。只在焦点确实丢失时找回原行，不按列表位置猜测。
      const id = focused.current.dataset.childId;
      if (!id || last?.owner !== owner || !focusRun(root, id)) home();
    }
  });

  return <div ref={panel} data-testid="subagent-dock" data-session-id={owner}
    onFocusCapture={event => { focused.current = event.target; }} className="flex min-h-0 min-w-0 flex-1 flex-col">
    {source?.auxiliary && !gone && <div className={"flex min-w-0 shrink-0 flex-wrap items-center justify-between gap-1 border-b border-(--color-hairline) px-2 py-1 text-(length:--font-size-meta) " + subtext}>
      {source.onReturnAux && <button type="button" data-testid="subagent-return-aux" className={flatAction}
        onClick={source.onReturnAux} aria-label={t("subagent.returnAux")}>
        <ChevronLeft size={14} strokeWidth={1.5} aria-hidden />{t("subagent.auxTab")}
      </button>}
      {source.onMain && <button type="button" data-testid="subagent-show-main" className={flatAction}
        onClick={source.onMain}>{t("subagent.showMain")}</button>}
    </div>}
    {selected ? (
      <RunConversation key={JSON.stringify([owner, selected.childId])} t={t} source={source} run={selected}
        onBack={onBack} onCancelRun={onCancelRun} code={code} onOpenFile={onOpenFile} grouping={stream?.grouping} stream={stream} />
    ) : (
      <SubagentsList key={owner} t={t} source={source} runs={runs} onOpen={id => onSelect?.(id)}
        archive={archive} onArchive={onArchive} onCancelRun={onCancelRun} />
    )}
  </div>;
}

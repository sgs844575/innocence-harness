import { useEffect, useId, useState, type ReactNode } from "react";
import { ChevronRight, FileDiff } from "lucide-react";
import type { ChatMessage } from "../../../../shared/ipc";
import type { CodeAppearance } from "./MarkdownView";
import { ToolTimeline } from "./ToolRow";
import type { ToolRowModel } from "./toolRows";
import { turnSummary } from "./responseSummaryModel";
import { ChangeCounts } from "../ChangeCounts";

export function TurnSummary({ message, enabled, children, t, code, onOpenFile }: {
  message: ChatMessage;
  enabled?: boolean;
  children: ReactNode[];
  t: (key: string) => string;
  code?: CodeAppearance;
  onOpenFile?: (row: ToolRowModel) => void;
}): React.JSX.Element {
  const summary = enabled ? turnSummary(message) : null;
  const [expanded, setExpanded] = useState(false);
  const panelId = useId();
  useEffect(() => {
    // 工具失败时沿用旧「执行过程」默认展开，避免错误被摘要行遮住。
    if (summary?.hasErrors) setExpanded(true);
  }, [summary?.hasErrors]);
  if (!summary) return <>{children}</>;
  const additions = summary.files.reduce((sum, file) => sum + file.additions, 0);
  const deletions = summary.files.reduce((sum, file) => sum + file.deletions, 0);
  return <>
    <div>
      <button
        type="button"
        aria-expanded={expanded}
        aria-controls={panelId}
        onClick={() => setExpanded((value) => !value)}
        className="flex min-h-8 w-full items-center gap-2 px-0 text-left text-(length:--font-size-small) text-(--color-muted) hover:text-(--color-foreground)"
      >
        <ChevronRight
          size={16}
          strokeWidth={1.5}
          aria-hidden
          className={`size-4 shrink-0 transition-[transform] duration-(--duration-fast) ease-(--ease-smooth-out) motion-reduce:transition-none ${
            expanded ? "rotate-90" : ""
          }`}
        />
        <span className="min-w-0 truncate">
          {t("turn.summary").replace("{files}", String(summary.files.length)).replace("{commands}", String(summary.commandCount))}
        </span>
        <ChangeCounts t={t} additions={additions} deletions={deletions} className="ml-auto" />
      </button>
      <div id={panelId} aria-hidden={!expanded} inert={!expanded} className="acc-panel" data-open={expanded}>
        <div className="acc-panel-inner">
          <div className="flex flex-col gap-4 pt-2">{children.slice(0, summary.conclusionIndex)}</div>
        </div>
      </div>
    </div>
    {children.slice(summary.conclusionIndex)}
    {summary.files.length > 0 && <section aria-label={t("chat.summary.changes")} className="mt-3 overflow-hidden rounded-(--radius-pop) border border-(--color-border)">
      <div className="flex items-center gap-3 border-b border-(--color-border) bg-(--color-panel) px-3 py-3">
        <FileDiff size={20} strokeWidth={1.5} className="shrink-0 text-(--color-muted)" />
        <div>
          <div className="font-(--font-weight-emphasis) text-(--color-foreground-strong)">{t("chat.summary.files").replace("{count}", String(summary.files.length))}</div>
          <div className="flex gap-2 font-mono text-xs" title={t("chat.summary.counts")}>
            <span className="text-(--color-diff-add)">+{additions}</span>
            <span className="text-(--color-diff-del)">−{deletions}</span>
          </div>
          <p className="mt-1 text-(length:--font-size-meta) leading-(--line-height-small) text-(--color-faint)">{t("chat.summary.counts")}</p>
        </div>
      </div>
      <div className="max-h-60 overflow-y-auto scrollbar-thin divide-y divide-(--color-hairline)">
        {summary.files.map((file) => <details key={file.path}>
          <summary className="flex items-center gap-3 px-3 py-2 hover:bg-(--color-hover) focus-visible:outline-(--color-accent)">
            <span className="min-w-0 flex-1 truncate font-mono text-xs" title={file.path}>{file.path}</span>
            <span className="shrink-0 font-mono text-xs text-(--color-diff-add)">+{file.additions}</span>
            <span className="shrink-0 font-mono text-xs text-(--color-diff-del)">−{file.deletions}</span>
          </summary>
          <div className="px-3 pb-3"><ToolTimeline t={t} rows={file.rows} code={code} onOpenFile={onOpenFile} /></div>
        </details>)}
      </div>
    </section>}
  </>;
}

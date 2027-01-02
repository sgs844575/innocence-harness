import { useId, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { ArrowUpRight, ChevronRight, CircleSlash, CircleX, FileClock, FileDiff } from "lucide-react";
import type { OpenTurnReview } from "../../state/useTurnReview";
import type { ChatMessage } from "../../../../shared/ipc";
import type { CodeAppearance } from "./MarkdownView";
import { ToolTimeline, type ToolRowTarget } from "./ToolRow";
import type { messageTimeline } from "./messageTimeline";
import type { ToolRowModel } from "./toolRows";
import { turnSummary } from "./responseSummaryModel";
import { ChangeCounts } from "../ChangeCounts";

/** 文件清单保留原生展开语义，收起时不挂载重复的整条工具时间线。 */
function ChangeDetails({ header, children }: { header: ReactNode; children: ReactNode }) {
  const [open, setOpen] = useState(false);
  return <details onToggle={event => setOpen(event.currentTarget.open)}>
    {header}
    {open && children}
  </details>;
}

export function TurnSummary({ message, timeline, target, textTarget, enabled, continuable, children, t, code, onOpenFile, onReviewTurn, reviewNumber }: {
  message: ChatMessage;
  timeline: ReturnType<typeof messageTimeline>;
  target?: ToolRowTarget;
  textTarget?: { key: string; segment: number };
  enabled?: boolean;
  continuable?: boolean;
  children: (selection?: ToolRowTarget) => ReactNode[];
  t: (key: string) => string;
  code?: CodeAppearance;
  onOpenFile?: (row: ToolRowModel) => void;
  onReviewTurn?: OpenTurnReview;
  reviewNumber?: number;
}): React.JSX.Element {
  const summary = enabled && !continuable ? turnSummary(message, timeline) : null;
  const [manual, setManual] = useState<boolean>();
  const [jump, setJump] = useState<ToolRowTarget>();
  const next = useRef(0);
  const panelId = useId();
  const reveal = summary && textTarget && textTarget.segment < summary.conclusionIndex ? textTarget.key : undefined;
  const expanded = !summary || (manual ?? Boolean(summary.hasErrors || target || reveal));
  useLayoutEffect(() => {
    if (target?.rowKey || reveal) setManual(true);
    setJump(undefined);
  }, [target?.rowKey, target?.sequence, reveal]);
  const content = children(jump ?? target);
  const label = reviewNumber ? t("turnReview.turn").replace("{n}", String(reviewNumber)) : "";
  const review = !message.streaming && onReviewTurn && (
    <button type="button" aria-label={[label, t("turnReview.open")].filter(Boolean).join(" · ")}
      className="inline-flex min-h-7 shrink-0 items-center gap-1 rounded-(--radius-control-sm) bg-(--color-surface) px-2 text-(length:--font-size-small) text-(--color-foreground) hover:bg-(--color-hover)"
      onClick={(event) => onReviewTurn(message.id, event.currentTarget)}>
      {t("turnReview.open")}<ArrowUpRight size={14} strokeWidth={1.5} aria-hidden />
    </button>
  );
  const standalone = review && (
    <div className="flex items-center gap-2 text-(length:--font-size-small) text-(--color-muted)">
      <FileClock size={15} strokeWidth={1.5} aria-hidden />{label}{review}
    </div>
  );
  if (!enabled) return <>{content}{standalone}</>;
  const files = summary?.files ?? [];
  const additions = files.reduce((sum, file) => sum + file.additions, 0);
  const deletions = files.reduce((sum, file) => sum + file.deletions, 0);
  const visibleErrors = summary?.hasErrors ? timeline.segments.flatMap(part =>
    part.kind === "tools" ? part.rows.filter(row => row.isError) : []) : [];
  const jumpButton = (cancelled: boolean) => {
    const matches = visibleErrors.filter(row => !!row.cancelled === cancelled);
    const rowKey = matches[0]?.rowKey;
    if (!rowKey) return null;
    const Icon = cancelled ? CircleSlash : CircleX;
    const kind = cancelled ? "cancelled" : "failed";
    const count = t(cancelled ? "tool.group.cancellations" : "tool.group.failures").replace("{n}", String(matches.length));
    const action = t(cancelled ? "tool.group.jumpCancelled" : "tool.group.jumpFailed");
    return <button type="button" className="tool-flag" data-kind={kind} data-testid={"turn-" + kind}
      aria-controls={panelId} aria-label={action + " · " + count}
      onClick={() => {
        setManual(true);
        setJump({ rowKey, sequence: --next.current });
      }}>
      <Icon size={13} strokeWidth={1.5} aria-hidden />{count}
    </button>;
  };
  // 实况和完成态共用同一个过程容器，避免出现摘要时卸载用户正在阅读的回执。
  return <>
    <div className={summary ? "min-w-0" : "contents"}>
      {summary && <div className="tool-timeline">
        <div className="tool-group-header">
          <button
            type="button"
            aria-expanded={expanded}
            aria-controls={panelId}
            onClick={() => { setManual(!expanded); setJump(undefined); }}
            className="flex min-h-8 min-w-0 flex-1 items-center gap-2 px-0 text-left text-(length:--font-size-small) text-(--color-muted) hover:text-(--color-foreground)"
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
          {jumpButton(false)}
          {jumpButton(true)}
        </div>
      </div>}
      <div id={panelId} aria-hidden={!expanded} inert={!expanded} data-open={expanded}
        className={!summary ? "contents" : target || jump || reveal ? "acc-panel transition-none!" : "acc-panel"}
        onClickCapture={event => {
          if (!summary && event.target instanceof Element &&
            event.target.closest('.tool-flag, .tool-timeline button[aria-expanded="false"]')) setManual(true);
        }}>
        <div className={summary ? "acc-panel-inner" : "contents"}>
          <div className={summary ? "flex flex-col gap-4 pt-2" : "contents"}>
            {expanded && (summary ? content.slice(0, summary.conclusionIndex) : content)}
          </div>
        </div>
      </div>
    </div>
    {summary && content.slice(summary.conclusionIndex)}
    {!files.length && standalone}
    {summary && files.length > 0 && <section aria-label={t("chat.summary.changes")} className="mt-3 overflow-hidden rounded-(--radius-pop) border border-(--color-border)">
      <div className="flex items-center gap-3 border-b border-(--color-border) bg-(--color-panel) px-3 py-3">
        <FileDiff size={20} strokeWidth={1.5} className="shrink-0 text-(--color-muted)" />
        <div className="min-w-0 flex-1">
          <div className="font-(--font-weight-emphasis) text-(--color-foreground-strong)">{t("chat.summary.files").replace("{count}", String(summary.files.length))}</div>
          <div className="flex gap-2 font-mono text-xs" title={t("chat.summary.counts")}>
            <span className="text-(--color-diff-add)">+{additions}</span>
            <span className="text-(--color-diff-del)">−{deletions}</span>
          </div>
          <p className="mt-1 text-(length:--font-size-meta) leading-(--line-height-small) text-(--color-faint)">{t("chat.summary.counts")}</p>
        </div>
        {review}
      </div>
      <div className="max-h-60 overflow-y-auto scrollbar-thin divide-y divide-(--color-hairline)">
        {summary.files.map((file) => <div className="relative" key={file.path}>
          <ChangeDetails header={<summary className={`flex items-center gap-3 px-3 py-2 hover:bg-(--color-hover) focus-visible:outline-(--color-accent) ${review ? "pr-10" : ""}`}>
            <span className="min-w-0 flex-1 truncate font-mono text-xs" title={file.path}>{file.path}</span>
            <span className="shrink-0 font-mono text-xs text-(--color-diff-add)">+{file.additions}</span>
            <span className="shrink-0 font-mono text-xs text-(--color-diff-del)">−{file.deletions}</span>
          </summary>}>
            <div className="px-3 pb-3"><ToolTimeline t={t} rows={file.rows} code={code} onOpenFile={onOpenFile} /></div>
          </ChangeDetails>
          {review && onReviewTurn && <button type="button" aria-label={`${t("turnReview.open")} · ${file.path}`}
            className="absolute right-1 top-1 grid size-6 place-items-center rounded-(--radius-control-sm) text-(--color-muted) hover:bg-(--color-hover)"
            onClick={(event) => onReviewTurn(message.id, event.currentTarget, file.path)}>
            <ArrowUpRight size={14} strokeWidth={1.5} aria-hidden />
          </button>}
        </div>)}
      </div>
    </section>}
  </>;
}

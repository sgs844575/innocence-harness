// 「子代理」标签的列表视图（从 RightDock 按职责拆出）：运行列表（进行中
// 主视图 + 「查看全部」终态归档视图）。运行会话视图（RunConversation）在同名
// 目录 RunConversation.tsx——与主聊天时间线同一表现语言。
import { Bot, ChevronLeft, CircleCheck, CircleSlash, CircleX, LoaderCircle, Square } from "lucide-react";
import { formatRunDuration, groupRunsByLiveness, type SubagentRun } from "../../state/subagentRuns";
import { relativeTime } from "../../lib/time";

export function isRunning(run: SubagentRun): boolean {
  return run.status === "started" || run.status === "running";
}

/** 状态图标（列表行与对话视图头共用）。 */
export function statusIcon(run: SubagentRun): React.JSX.Element {
  if (run.status === "completed")
    return <CircleCheck size={16} strokeWidth={1.5} className="shrink-0 text-(--color-tool-ok)" aria-hidden />;
  if (run.status === "failed")
    return <CircleX size={16} strokeWidth={1.5} className="shrink-0 text-(--color-tool-err)" aria-hidden />;
  if (run.status === "cancelled")
    return <CircleSlash size={16} strokeWidth={1.5} className="shrink-0 text-(--color-faint)" aria-hidden />;
  return <LoaderCircle size={16} strokeWidth={1.5} className="shrink-0 animate-spin text-(--color-accent)" aria-hidden />;
}

/** 列表行：标题与时长/时间两行，运行中保留唯一额外交互「停止」。 */
export function RunCard({
  t,
  run,
  onOpen,
  onStop,
  stopDisabled = false,
}: {
  t: (key: string) => string;
  run: SubagentRun;
  onOpen: () => void;
  onStop?: () => void;
  stopDisabled?: boolean;
}): React.JSX.Element {
  const title = run.description || run.agentType || t("dock.subagents");
  const timing = isRunning(run)
    ? `${t("capsule.subagents.elapsed")} ${formatRunDuration(t, run.startedAt, run.endedAt ?? Date.now())}`
    : `${t(`dock.status.${run.status}`)} · ${relativeTime(t, run.endedAt ?? run.startedAt)}`;
  return (
    <div className="flex min-w-0 items-center gap-2 min-h-(--space-8) text-(length:--font-size-small) text-(--color-muted)">
      <button type="button" onClick={onOpen} className="block min-w-0 flex-1 text-left">
        <span className="flex min-w-0 items-center gap-2">
          {statusIcon(run)}
          <span className="flex min-w-0 flex-1 flex-col gap-1">
            <span className="min-w-0 truncate" title={title}>{title}</span>
            <span className="text-(length:--font-size-meta) font-mono text-(--color-faint)">
              {timing}
            </span>
          </span>
        </span>
      </button>
      {onStop && (
        <button
          type="button"
          onClick={onStop}
          disabled={stopDisabled}
          aria-label={`${t("capsule.stop")} ${title}`}
          aria-description={stopDisabled ? t("dock.tile.unavailable") : undefined}
          className="inline-flex h-(--layout-control-height) shrink-0 items-center gap-1 rounded-(--radius-control-sm) border-[length:var(--border-width-hairline)] border-(--color-border) px-2 text-(length:--font-size-meta) text-(--color-foreground) hover:bg-(--color-hover) disabled:cursor-not-allowed disabled:opacity-45"
        >
          <Square size={12} strokeWidth={1.5} className="text-(--color-tool-err)" aria-hidden />
          {t("capsule.stop")}
        </button>
      )}
    </div>
  );
}

/** 列表视图（含空态）——主列表只展示进行中的子代理；终态（完成/失败/取消，
 *  即「已完成」大类，失败/取消在组内以各自状态标出）全部归档进「查看全部」
 *  次级视图（archive=true，胶囊「查看全部」直达），返回钮回到进行中列表。
 *  两组各自按创建时间倒序（新→旧）。 */
export function SubagentsList({
  t,
  runs,
  onOpen,
  archive = false,
  onArchive,
  onCancelRun,
}: {
  t: (key: string) => string;
  runs: SubagentRun[];
  onOpen: (childId: string) => void;
  /** 归档视图（已完成的子代理）。 */
  archive?: boolean;
  onArchive?: (open: boolean) => void;
  /** 停止运行中的子代理；缺省时按钮禁用并说明原因。 */
  onCancelRun?: (childId: string) => void;
}): React.JSX.Element {
  const groups = groupRunsByLiveness(runs);
  if (archive) {
    return (
      <div className="flex min-h-0 flex-1 flex-col">
        <div className="scrollbar-thin min-h-0 flex-1 overflow-y-auto p-4">
          <button
            type="button"
            onClick={() => onArchive?.(false)}
            aria-label={t("dock.back")}
            title={t("dock.back")}
            className="mb-2 flex items-center gap-1 p-0 text-[13px] text-(--color-muted) hover:text-(--color-foreground)"
          >
            <ChevronLeft size={15} strokeWidth={1.5} aria-hidden />
            {t("dock.back")}
          </button>
          <div className="mb-3 flex items-center gap-2">
            <h2 className="text-(length:--font-size-heading) font-semibold text-(--color-foreground-strong)">
              {t("dock.subagents.completedGroup")}
            </h2>
            <span className="font-mono text-(length:--font-size-meta) text-(--color-faint)">
              {groups.completed.length}
            </span>
          </div>
          {groups.completed.length === 0 ? (
            <div className="flex h-40 flex-col items-center justify-center gap-2 px-6 text-center text-(--color-faint)">
              <Bot size={22} strokeWidth={1.3} aria-hidden />
              <span className="text-[13px]">{t("dock.subagents.completedGroup")}</span>
            </div>
          ) : (
            <div className="flex flex-col gap-2">
              {groups.completed.map((run) => (
                <RunCard key={run.childId} t={t} run={run} onOpen={() => onOpen(run.childId)} />
              ))}
            </div>
          )}
        </div>
      </div>
    );
  }
  return (
    <div className="scrollbar-thin min-h-0 flex-1 overflow-y-auto p-4">
      {runs.length === 0 ? (
        <div className="flex h-full flex-col items-center justify-center gap-2 px-6 text-center text-(--color-faint)">
          <Bot size={22} strokeWidth={1.3} aria-hidden />
          <span className="text-[13px]">{t("dock.empty")}</span>
        </div>
      ) : (
        <>
          <div className="mb-3 flex items-center gap-2">
            <h2 className="text-(length:--font-size-heading) font-semibold text-(--color-foreground-strong)">
              {t("dock.subagents.runningGroup")}
            </h2>
            <span className="font-mono text-(length:--font-size-meta) text-(--color-faint)">
              {groups.running.length}
            </span>
          </div>
          {groups.running.length > 0 ? (
            <div className="flex flex-col gap-2">
              {groups.running.map((run) => (
                <RunCard
                  key={run.childId}
                  t={t}
                  run={run}
                  onOpen={() => onOpen(run.childId)}
                  onStop={() => onCancelRun?.(run.childId)}
                  stopDisabled={!onCancelRun}
                />
              ))}
            </div>
          ) : (
            <div className="px-1 py-6 text-center text-[13px] text-(--color-faint)">
              {t("dock.subagents.liveEmpty")}
            </div>
          )}
          {groups.completed.length > 0 && (
            <div className="mt-4 flex items-center gap-2 border-t border-(--color-hairline) pt-3">
              <button
                type="button"
                onClick={() => onArchive?.(true)}
                title={t("capsule.subagents.openList")}
                className="inline-flex items-center gap-1 p-0 text-(length:--font-size-small) text-(--color-accent) hover:underline hover:underline-offset-4"
              >
                {t("dock.subagents.viewAll")} {groups.completed.length} ›
              </button>
            </div>
          )}
        </>
      )}
    </div>
  );
}

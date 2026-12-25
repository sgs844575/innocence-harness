import type { ChatContextUsageSnapshot } from "../../../../shared/ipc";
import { ContextMeter } from "../composer/ContextMeter";

interface Props {
  t: (key: string) => string;
  workspaceRoot?: string;
  contextUsage?: ChatContextUsageSnapshot | null;
}

/** 落地页输入卡下方状态行：左侧路径/快捷键提示，右侧上下文容量。 */
export function LandingStatusRow({ t, workspaceRoot = "", contextUsage }: Props): React.JSX.Element {
  const percent = Math.min(100, Math.max(0, Math.round((contextUsage?.contextWindow ? contextUsage.inputTokens / contextUsage.contextWindow : 0) * 100)));
  return (
    <div
      data-testid="landing-status-row"
      className="mt-2 flex min-w-0 items-center gap-2 text-(length:--font-size-meta) leading-(--line-height-meta) text-(--color-faint)"
    >
      <span className="min-w-0 flex-1 truncate font-mono" title={workspaceRoot || undefined}>
        {workspaceRoot || t("composer.keyboardHint")}
      </span>
      <span className="flex shrink-0 items-center gap-1">
        <ContextMeter t={t} snapshot={contextUsage ?? null} />
        <span className="font-mono tabular-nums">{percent}%</span>
      </span>
    </div>
  );
}

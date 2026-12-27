import { History, Shield, ShieldBan, ShieldCheck, TriangleAlert, UserCheck } from "lucide-react";
import type { PermissionPrecheck } from "../../../../shared/ipc";

export interface PrecheckDisplayProps {
  t: (key: string) => string;
  /** 宿主提供的本次调用预审结果；缺失时不展示。 */
  precheck?: PermissionPrecheck;
  /** 真实工具名与调用目标，不使用结果文本推测。 */
  toolName?: string;
  target?: string;
  /** 仅实时待处理询问显示「等待你决定」；已落定结果不保留等待文字。 */
  pending?: boolean;
  /** 审批卡内的紧凑布局，给正文、拒绝附注与操作留出空间。 */
  compact?: boolean;
}

function verdict(precheck: PermissionPrecheck): {
  state: "allow" | "deny" | "ask";
  label: string;
  badge?: string;
  reason?: string;
  reasonLabel?: string;
  tone: "ok" | "err" | "warn";
  Icon: typeof ShieldCheck;
  mark: "ok" | "err" | "warn" | "neutral";
} | null {
  if (precheck.decision === "allow") {
    const cached = precheck.cached === true;
    return {
      state: "allow",
      label: cached ? "chat.precheck.cached" : "chat.precheck.allowed",
      reason: precheck.reason,
      reasonLabel: "chat.precheck.reason",
      tone: "ok",
      Icon: cached ? History : ShieldCheck,
      mark: "ok",
    };
  }
  if (precheck.decision === "deny") {
    const cached = precheck.cached === true;
    return {
      state: "deny",
      label: cached ? "chat.precheck.cachedDenied" : "chat.precheck.denied",
      reason: precheck.reason,
      reasonLabel: "chat.precheck.reason",
      tone: "err",
      Icon: cached ? History : ShieldBan,
      mark: "err",
    };
  }
  if (precheck.decision !== "ask") return null;
  const fallback = precheck.fallback;
  return {
    state: "ask",
    label: fallback === "undecided" ? "chat.precheck.fallback" : fallback === "timeout" ? "chat.precheck.fallbackTimeout" : "chat.precheck.fallbackError",
    badge: fallback === "undecided" ? "chat.precheck.escalated" : fallback === "timeout" ? "chat.precheck.timeout" : "chat.precheck.previewError",
    reason: precheck.reason,
    reasonLabel: fallback === "undecided" ? "chat.precheck.reason" : "chat.precheck.manualReason",
    tone: "warn",
    Icon: fallback === "undecided" ? Shield : TriangleAlert,
    mark: fallback === "undecided" ? "neutral" : "warn",
  };
}

/** 签收稿的逐调用预审卡；只显示宿主实际提供的判定与理由。 */
export function PrecheckDisplay({ t, precheck, toolName, target, pending = false, compact = false }: PrecheckDisplayProps): React.JSX.Element | null {
  if (!precheck || typeof precheck !== "object" || Array.isArray(precheck)) return null;
  if (precheck.decision === "ask") {
    if (precheck.fallback !== "undecided" && precheck.fallback !== "timeout" && precheck.fallback !== "error") return null;
    if (precheck.reason !== undefined && typeof precheck.reason !== "string") return null;
  } else if (precheck.decision !== "allow" && precheck.decision !== "deny") {
    return null;
  } else if (typeof precheck.reason !== "string" || (precheck.cached !== undefined && typeof precheck.cached !== "boolean")) {
    return null;
  }
  const result = verdict(precheck);
  if (!result) return null;
  const { state, label: verdictLabel, badge, reason, reasonLabel, tone, Icon, mark } = result;
  const label = state === "ask" && !pending && (precheck as Extract<PermissionPrecheck, { decision: "ask" }>).fallback === "undecided"
    ? "chat.precheck.noVerdict"
    : verdictLabel;
  const hasReason = typeof reason === "string" && reason.trim().length > 0;
  const awaiting = state === "ask" && pending;
  return (
    <div
      data-testid="permission-precheck"
      data-tone={tone}
      data-precheck-state={state}
      data-precheck-cached={precheck.decision !== "ask" && precheck.cached === true ? "true" : undefined}
      data-precheck-fallback={state === "ask" ? (precheck as Extract<PermissionPrecheck, { decision: "ask" }>).fallback : undefined}
      data-precheck-pending={pending ? "true" : "false"}
      className={`flex min-w-0 flex-col ${compact ? "gap-(--space-1) p-(--space-2)" : "gap-(--space-2) p-(--space-3)"} rounded-(--radius-pop) border border-(--color-border) bg-(--color-raised) text-(--color-foreground) ${
        tone === "ok" ? "border-[color-mix(in_srgb,var(--color-tool-ok)_28%,var(--color-border))]" : tone === "err" ? "border-[color-mix(in_srgb,var(--color-tool-err)_28%,var(--color-border))]" : "border-[color-mix(in_srgb,var(--color-tool-warn)_28%,var(--color-border))]"
      }`}
    >
      <div className="flex min-w-0 flex-wrap items-center gap-(--space-2)">
        <span aria-hidden className={`grid shrink-0 place-items-center ${mark === "ok" ? "text-(--color-tool-ok)" : mark === "err" ? "text-(--color-tool-err)" : mark === "warn" ? "text-(--color-tool-warn)" : "text-(--color-faint)"}`}>
          <Icon size={16} strokeWidth={1.5} className="size-(--icon-size-sm)" />
        </span>
        <span className={`text-(length:--font-size-small) font-(--font-weight-emphasis) ${tone === "ok" ? "text-(--color-tool-ok)" : tone === "err" ? "text-(--color-tool-err)" : "text-(--color-foreground-strong)"}`}>
          {t(label)}
        </span>
        {badge ? (
          <span className="inline-flex h-5 items-center rounded-(--radius-pill) border border-(--color-border) bg-(--color-surface) px-(--space-2) text-(length:--font-size-meta) whitespace-nowrap text-(--color-muted)">
            {t(badge)}
          </span>
        ) : null}
        {toolName || target ? (
          <span className="ml-auto inline-flex min-w-0 max-w-full items-center gap-(--space-1) text-(length:--font-size-small) text-(--color-muted)">
            {toolName ? <span className="shrink-0 font-mono text-(length:--font-size-meta)">{toolName}</span> : null}
            {target ? <span className="min-w-0 truncate font-mono text-(length:--font-size-meta)">{target}</span> : null}
          </span>
        ) : null}
      </div>
      {hasReason ? (
        <p className="m-0 text-(length:--font-size-small) leading-(--line-height-small) break-words text-(--color-foreground)">
          <span className="text-(--color-muted)">{t(reasonLabel!)} · </span>
          <span className="whitespace-pre-wrap break-words">{reason}</span>
        </p>
      ) : null}
      {state === "deny" ? (
        <div className="flex items-start gap-(--space-2)">
          <Icon aria-hidden className="mt-(--space-1) size-(--icon-size-sm) shrink-0 text-(--color-tool-err)" />
          <div className="min-w-0 flex-1">
            <div className="text-(length:--font-size-small) font-(--font-weight-emphasis) text-(--color-foreground-strong)">{t("chat.precheck.autoDenied")}</div>
          </div>
        </div>
      ) : null}
      {awaiting ? (
        compact ? (
          <div data-testid="permission-precheck-decision" className="flex items-center gap-(--space-2) border-t border-(--color-hairline) pt-(--space-2) text-(length:--font-size-small) font-(--font-weight-emphasis) text-(--color-foreground-strong)">
            <UserCheck aria-hidden className="size-(--icon-size-sm) shrink-0 text-(--color-faint)" />
            <span>{t("chat.precheck.yourDecision")}</span>
            <span aria-hidden className="text-(--color-faint)">·</span>
            <span className="font-(--font-weight-regular) text-(--color-muted)">{t("chat.precheck.awaiting")}</span>
          </div>
        ) : (
          <div className="flex items-start gap-(--space-2)">
            <UserCheck aria-hidden className="mt-(--space-1) size-(--icon-size-sm) shrink-0 text-(--color-faint)" />
            <div className="min-w-0 flex-1">
              <div data-testid="permission-precheck-decision" className="text-(length:--font-size-small) font-(--font-weight-emphasis) text-(--color-foreground-strong)">{t("chat.precheck.yourDecision")} · {t("chat.precheck.awaiting")}</div>
              <div className="mt-(--space-1) text-(length:--font-size-small) leading-(--line-height-small) break-words text-(--color-muted)">{t("chat.precheck.awaitingNote")}</div>
            </div>
          </div>
        )
      ) : null}
    </div>
  );
}

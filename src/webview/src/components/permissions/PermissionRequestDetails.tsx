import { Info, TriangleAlert } from "lucide-react";
import type { ChatPermissionEvent, PermissionRuleErrorCode } from "../../../../shared/ipc";
import { PermissionAction } from "./permissionControls";
import { unavailableText, type Translate } from "./permissionPresentation";

export function RequestArguments({ args }: { args: Record<string, unknown> }): React.JSX.Element | null {
  const entries = Object.entries(args);
  if (!entries.length) return null;
  return (
    <div className="mt-(--space-3) flex flex-col gap-(--space-2)">
      {entries.map(([key, value]) => (
        <div key={key} className="flex flex-wrap items-baseline gap-(--space-2) rounded-(--radius-control) bg-(--color-surface) px-(--space-3) py-(--space-2) leading-(--line-height-body)">
          <span className="shrink-0 font-mono text-(length:--font-size-small) text-(--color-muted)">{key}</span>
          <span className="min-w-0 break-words font-mono text-(length:--font-size-small) text-(--color-foreground-strong)">{displayValue(value)}</span>
        </div>
      ))}
    </div>
  );
}

function displayValue(value: unknown): string {
  if (typeof value === "string") return value;
  if (value === undefined) return "undefined";
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return unavailableValue;
  }
}

// 不把序列化异常或原始错误文本带到界面。
const unavailableValue = "[unavailable]";

export function RequestNotice({ t, code, onReload, reloadDisabled = false }: {
  t: Translate;
  code: PermissionRuleErrorCode;
  onReload?: () => void;
  reloadDisabled?: boolean;
}): React.JSX.Element {
  const stale = code === "stale";
  return (
    <div role="alert" className="mt-(--space-3) flex items-start gap-(--space-2) text-(length:--font-size-body) leading-(--line-height-body)">
      {stale || code === "ambiguous" ? <TriangleAlert aria-hidden className="mt-(--space-1) size-(--icon-size-sm) shrink-0 text-(--color-tool-warn)" /> : <Info aria-hidden className="mt-(--space-1) size-(--icon-size-sm) shrink-0 text-(--color-muted)" />}
      <div className="min-w-0 flex-1 break-words text-(--color-foreground-strong)">
        <p className="m-0">{unavailableText(t, code)}</p>
        {stale && onReload ? (
          <div className="mt-(--space-2) flex flex-wrap gap-(--space-2)">
            <PermissionAction tone="secondary" disabled={reloadDisabled} onClick={onReload}>{t("permission.rules.reload")}</PermissionAction>
          </div>
        ) : null}
      </div>
    </div>
  );
}

export function PlanBody({ t, request }: { t: Translate; request: ChatPermissionEvent }): React.JSX.Element {
  const plan = typeof request.args.plan === "string" && request.args.plan.trim() ? request.args.plan : "";
  const summary = typeof request.args.summary === "string" && request.args.summary.trim() ? request.args.summary : "";
  if (!plan) {
    return (
      <div role="alert" className="mt-(--space-3) flex items-start gap-(--space-2) text-(length:--font-size-body) leading-(--line-height-body)">
        <TriangleAlert aria-hidden className="mt-(--space-1) size-(--icon-size-sm) shrink-0 text-(--color-tool-warn)" />
        <p className="m-0 text-(--color-foreground-strong)">{t("permission.card.planMissing")}</p>
      </div>
    );
  }
  return (
    <>
      <div data-testid="permission-plan-body" className="mt-(--space-2) flex min-h-(--layout-card-min-height) flex-auto flex-col gap-(--space-2) overflow-y-auto [@media(max-height:760px)]:mt-(--space-1) [@media(max-height:760px)]:gap-(--space-1)">
        {summary ? (
          <div className="flex shrink-0 items-baseline gap-(--space-2) text-(length:--font-size-body) leading-(--line-height-body)">
            <span className="shrink-0 text-(length:--font-size-small) font-(--font-weight-emphasis) tracking-(--tracking-ui) text-(--color-muted)">{t("permission.card.summary")}</span>
            <span className="min-w-0 flex-1 break-words text-(--color-foreground-strong)">{summary}</span>
          </div>
        ) : null}
        <div className="shrink-0 text-(length:--font-size-small) font-(--font-weight-emphasis) tracking-(--tracking-ui) text-(--color-muted)">{t("permission.card.plan")}</div>
        <pre tabIndex={0} aria-label={t("permission.card.plan")} className="max-h-[min(16dvh,170px)] shrink-0 overflow-auto whitespace-pre-wrap break-words rounded-(--radius-control) border border-(--color-hairline) bg-(--color-markdown-code) p-(--space-3) font-mono text-(length:--font-size-body) leading-(--line-height-body) text-(--color-foreground-strong) focus-visible:outline-(length:--focus-ring-width) focus-visible:outline-offset-(--focus-ring-offset) focus-visible:outline-(--color-accent) [@media(max-height:760px)]:max-h-[min(13dvh,100px)] [@media(max-height:680px)]:max-h-[min(10dvh,76px)]">{plan}</pre>
      </div>
      <p className="mt-(--space-2) shrink-0 text-(length:--font-size-body) leading-(--line-height-body) text-(--color-muted) [@media(max-height:760px)]:mt-(--space-1)">{t("permission.card.planAfterHint")}</p>
    </>
  );
}

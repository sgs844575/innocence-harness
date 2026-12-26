import { Check, ShieldBan, ShieldCheck } from "lucide-react";
import type { PermissionSource } from "../../../../shared/ipc";

const RECEIPTS = {
  projectAllow: { key: "permission.receipt.projectAllow", Icon: ShieldCheck },
  projectDeny: { key: "permission.receipt.projectDeny", Icon: ShieldBan },
  sessionGrant: { key: "permission.receipt.sessionGrant", Icon: Check },
  savedAllow: { key: "permission.receipt.savedAllow", Icon: ShieldCheck },
  savedDeny: { key: "permission.receipt.savedDeny", Icon: ShieldBan },
  savedDenyNote: { key: "permission.receipt.savedDenyNote", Icon: ShieldBan },
  planApproved: { key: "permission.receipt.planApproved", Icon: ShieldCheck },
  allowOnce: { key: "permission.receipt.allowOnce", Icon: Check },
  allowedSession: { key: "permission.receipt.allowedSession", Icon: Check },
  denied: { key: "permission.receipt.denied", Icon: ShieldBan },
  deniedNote: { key: "permission.receipt.deniedNote", Icon: ShieldBan },
} as const satisfies Record<PermissionSource, { key: string; Icon: typeof Check }>;

const DENIED_SOURCES = new Set<PermissionSource>([
  "projectDeny", "savedDeny", "savedDenyNote", "denied", "deniedNote",
]);

/** 本次工具结果的独立回执；只展示明确来源与宿主给出的附注区间。 */
export function PermissionReceipt({
  t,
  source,
  target,
  note,
}: {
  t: (key: string) => string;
  source?: PermissionSource;
  target?: string;
  note?: string;
}): React.JSX.Element | null {
  if (!source) return null;
  const { key, Icon } = RECEIPTS[source];
  const denied = DENIED_SOURCES.has(source);
  const hasNote = (source === "deniedNote" || source === "savedDenyNote")
    && note !== undefined && note.trim().length > 0;
  return (
    <div
      data-testid="permission-receipt"
      data-permission-source={source}
      className="flex min-w-0 items-start gap-(--space-2) rounded-(--radius-pop) border border-(--color-border) bg-(--color-raised) p-(--space-3) text-(--color-foreground) shadow-(--shadow-card)"
    >
      <span
        data-testid="permission-receipt-icon"
        aria-hidden
        className={`inline-flex shrink-0 items-center ${denied ? "text-(--color-tool-err)" : "text-(--color-tool-ok)"}`}
      >
        <Icon size={16} strokeWidth={1.5} className="size-(--icon-size-sm)" />
      </span>
      <div className="flex min-w-0 flex-1 flex-col gap-(--space-1)">
        <div className="text-(length:--font-size-body) leading-(--line-height-body) break-words text-(--color-foreground-strong)">
          {t(key)}
        </div>
        {target ? (
          <div className="text-(length:--font-size-body) leading-(--line-height-body) break-words text-(--color-muted)">
            {target}
          </div>
        ) : null}
        {source === "planApproved" ? (
          <div className="text-(length:--font-size-body) leading-(--line-height-body) break-words text-(--color-muted)">
            {t("permission.card.planAfterHint")}
          </div>
        ) : null}
        {hasNote ? (
          <div
            data-testid="permission-receipt-note"
            className="mt-(--space-1) rounded-(--radius-control) bg-(--color-surface) p-(--space-2) text-(length:--font-size-body) leading-(--line-height-body) whitespace-pre-wrap break-words text-(--color-foreground-strong)"
          >
            {note}
          </div>
        ) : null}
      </div>
    </div>
  );
}

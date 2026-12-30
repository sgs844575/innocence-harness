import { Activity, Bot, CircleHelp, Shield, UserRound, Users } from "lucide-react";
import type { ChatPermissionEvent, PermissionOrigin } from "../../../../shared/ipc";
import { originBadge, type Translate } from "./permissionPresentation";
import { CardOrigin, type CardIdentity } from "../pendingRequests/cards/CardIdentity";

export function PermissionHeader({ t, request, plan, item }: { t: Translate; request: ChatPermissionEvent; plan: boolean } & CardIdentity): React.JSX.Element {
  const origin = originBadge(t, request.origin);
  const Icon = originIcon(request.origin);
  return (
    <>
      <div className="flex flex-wrap items-center gap-(--space-2)">
        <Shield aria-hidden className="size-(--icon-size-md) shrink-0 text-(--color-mode-accent)" strokeWidth={1.5} />
        <h2 className="m-0 text-(length:--font-size-body) font-(--font-weight-emphasis) leading-(--line-height-body) text-(--color-foreground-strong)">{t(plan ? "permission.planApproval" : "permission.card.title")}</h2>
        <span className="min-w-0 flex-1" />
        {item ? <CardOrigin t={t} item={item} /> : <span className="inline-flex max-w-full flex-wrap items-center gap-(--space-1) gap-x-(--space-2) rounded-(--radius-control-sm) bg-(--color-surface) px-(--space-2) py-(--space-1) text-(length:--font-size-meta) leading-(--line-height-meta) text-(--color-muted)">
          <Icon aria-hidden className="size-(--icon-size-xs) shrink-0" />
          <span>{t("permission.card.sourceLabel")}</span>
          <span>{origin.label}</span>
          {origin.ids.length ? <span className="font-mono break-words">{origin.ids.join(" · ")}</span> : null}
        </span>}
      </div>
      <div className="mt-(--space-1) break-words font-mono text-(length:--font-size-small) leading-(--line-height-body) text-(--color-muted)">
        <span>{request.toolName}</span>
        <span className="mx-2 text-(--color-faint)">·</span>
        <span>{request.resource.action} · {request.resource.scope}</span>
      </div>
    </>
  );
}

function originIcon(origin?: PermissionOrigin): typeof Bot {
  if (!origin) return CircleHelp;
  switch (origin.kind) {
    case "subagent": return Bot;
    case "teammate": return Users;
    case "background": return Activity;
    default: return UserRound;
  }
}

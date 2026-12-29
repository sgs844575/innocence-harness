import { ArrowLeft, FileDiff } from "lucide-react";
import type { AutomationTranslate } from "../contracts";
import type { AutomationOrigin } from "./useAutomationNavigation";

const control = "inline-flex min-h-7 shrink-0 items-center gap-1.5 rounded-(--radius-control-sm) px-2 text-(--color-foreground) hover:bg-(--color-hover) focus-visible:outline-2 focus-visible:outline-(--color-accent)";

export function AutomationRunHeader({ origin, t }: { origin: AutomationOrigin; t: AutomationTranslate }) {
  const { target } = origin;
  const label = target === null ? t("automation.navigation.missing")
    : !target ? t("automation.navigation.checking")
    : target.kind === "turn" ? t("turnReview.turn").replace("{n}", String(target.turn))
    : t("automation.navigation.task");
  return (
    <div className="flex shrink-0 flex-wrap items-center gap-x-3 gap-y-1 border-b border-(--color-hairline) px-3 py-2 text-(length:--font-size-small)">
      <button ref={origin.backRef} type="button" className={control} onClick={origin.back}>
        <ArrowLeft size={15} strokeWidth={1.5} aria-hidden />{t("automation.navigation.back")}
      </button>
      <span role="status" className="min-w-0 flex-1 basis-20 text-(--color-muted)">{label}</span>
      {target?.kind === "task" && (
        <button type="button" className={control} onClick={origin.openTask}>
          <FileDiff size={15} strokeWidth={1.5} aria-hidden />{t("automation.navigation.openTask")}
        </button>
      )}
    </div>
  );
}

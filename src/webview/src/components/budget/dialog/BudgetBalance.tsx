import { Bell, CircleAlert, CircleDashed, Clock3, Info, TriangleAlert, type LucideIcon } from "lucide-react";
import type { ReactNode } from "react";
import type { BudgetSummary } from "../../../../../shared/budgetIpc";
import { useActiveRates } from "../chat/activeRates";
import { Amount, money, type Label } from "./budgetForm";
import type { BudgetEditor } from "./useBudgetEditor";

export function Notice({ children, tone = "", icon: Icon = Info, action }: {
  children: ReactNode; tone?: "" | "warning" | "danger" | "done"; icon?: LucideIcon; action?: ReactNode;
}) {
  return <div role={tone === "danger" ? "alert" : "status"} className={"notice " + tone}>
    <Icon size={16} strokeWidth={1.5} aria-hidden /><div>{children}</div>{action}
  </div>;
}

const active = (b: BudgetSummary) => b.policy.warnAt !== null || b.policy.stopAt !== null;
export const gap = (b: BudgetSummary) => Math.max(0, b.unknown - b.acknowledged);
export function coverage(b: BudgetSummary, label: Label) {
  return label("paid", { n: b.priced, total: new Amount(b.priced).plus(b.unknown).toFixed() });
}

export function Balance({ b, label }: { b: BudgetSummary; label: Label }) {
  const { warnAt, stopAt } = b.policy;
  const amount = new Amount(b.amount);
  const progress = stopAt && Math.min(100, amount.div(stopAt).times(100).toNumber());
  const limit = stopAt !== null && amount.gte(stopAt);
  const status = !active(b) ? "disabled" : limit ? amount.gt(stopAt!) ? "exceeded" : "limitNow" :
    b.blocked === "unknown" ? "unknown" : b.warned ? "warningNow" : undefined;
  const Icon = status === "warningNow" ? Bell : status === "disabled" ? CircleDashed : TriangleAlert;
  return <section className="balance" aria-label={label("current")}>
    <div className="balance-head"><span>{label("known")}</span><div className="grow" />
      {status && <span className={"flag" + (active(b) ? " warning" : "")}><Icon size={14} aria-hidden />{label(status)}</span>}
    </div>
    <div className="figure"><span className="amount" data-testid="budget-amount">{b.amount}</span>
      {stopAt !== null && <><span aria-hidden>/</span><span className="amount">{money(stopAt)}</span></>}
    </div>
    {stopAt !== null && stopAt > 0 &&
      <div role="meter" className={"track" + (limit ? " cap" : "")} aria-label={label("limitLabel")}
        aria-valuemin={0} aria-valuemax={100} aria-valuenow={progress!}
        aria-valuetext={label("remaining", { amount: b.amount, limit: money(stopAt) })}>
        <span style={{ transform: "scaleX(" + progress! / 100 + ")" }} />
        {warnAt !== null && <i title={label("warnLabel") + " " + money(warnAt)}
          style={{ left: new Amount(warnAt).div(stopAt).times(100).toNumber() + "%" }} />}
      </div>}
    {b.priced || b.unknown || b.pending ? <div className="cover">
      {!!(b.priced || b.unknown) && <span>{coverage(b, label)}</span>}
      {!!b.unknown && <span className="warning">{label("unknownN", { n: b.unknown })}</span>}
      {!!b.acknowledged && <span>{label("ackN", { n: b.acknowledged })}</span>}
      {!!b.pending && <span data-testid="budget-pending"><Clock3 aria-hidden size={13} />{label("pendingN", { n: b.pending })}</span>}
    </div> : <p className="hint">{label("emptyCount")}</p>}
  </section>;
}

export function projected(editor: BudgetEditor, b: BudgetSummary) {
  const { dirty, validation: { policy } } = editor.page;
  if (!dirty || !policy) return;
  const { stopAt, warnAt } = policy;
  if (stopAt === 0) return "stopZero";
  if (stopAt === null && warnAt === null) return "offBoth";
  const amount = new Amount(b.amount);
  if (stopAt !== null && amount.gte(stopAt)) return "stopsNow";
  if (stopAt !== null && gap(b)) return "gapOnSave";
  if (warnAt !== null && warnAt !== b.policy.warnAt && amount.gte(warnAt)) return "warnsNow";
}

export function AccountNotices({ editor, b }: { editor: BudgetEditor; b: BudgetSummary }) {
  const { label, page, manage } = editor;
  const { notice } = page.binding;
  const rates = useActiveRates();
  const current = b.target.kind === "session" ? rates : undefined;
  const event = notice?.event === "blocked" && notice.target.kind === b.target.kind &&
    (notice.target.kind === "background" || (b.target.kind !== "background" && b.target.id === notice.target.id))
    ? notice.reason : undefined;
  const manageButton = manage && <button type="button" className="flat" data-testid="budget-manage" onClick={manage}>
    {label("modelSettings")}</button>;
  const blocked = event === "price" ? "blockedPrice" : event === "limit" ? "blockedLimit" :
    event === "unknown" ? "blockedUnknown" : undefined;
  return <>
    {event === "storage" && <Notice tone="danger" icon={CircleAlert}>{label("recordError")}</Notice>}
    {blocked && <Notice tone="danger" icon={CircleAlert} action={event === "price" ? manageButton : undefined}>
      <strong>{label("blocked")}</strong> {label(blocked)}
    </Notice>}
    {!active(b) && (b.since > 0 || b.priced > 0 || b.unknown > 0) && <Notice>{label("retained")}</Notice>}
    {active(b) && !blocked && (b.blocked === "limit" && current !== "free"
      ? <p className="hint">{label("futureStop")}</p>
      : gap(b) > 0 ? <Notice tone="warning" icon={TriangleAlert}>{label(b.policy.stopAt !== null ? "uncertainStop" : "uncertainWarning")}</Notice>
      : b.unknown > 0 ? <p className="hint">{label("excludedGap")}</p> : null)}
    {current === "free" && <p className="hint">{label("freeHint")}</p>}
    {current === "missing" && event !== "price" && <Notice tone="warning" icon={TriangleAlert} action={manageButton}>
      {label("missingRates")} {b.policy.stopAt !== null ? label("priceNote") : active(b) ? label("priceMissingHint") : null}
    </Notice>}
    {b.pending > 0 && <Notice icon={Clock3}>{label("pendingBlock")} {label("pendingPrices")}</Notice>}
  </>;
}

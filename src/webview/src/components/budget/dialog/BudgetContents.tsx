import { CalendarClock, ChevronDown, CircleAlert, CircleCheck, Info, LoaderCircle, MessagesSquare, Server, TriangleAlert, Wallet } from "lucide-react";
import { AccountNotices, Balance, coverage, gap, Notice, projected } from "./BudgetBalance";
import { BudgetFields } from "./BudgetFields";
import { LinkedBudget, PolicySummary, started } from "./BudgetSummary";
import type { BudgetEditor } from "./useBudgetEditor";

function Help({ editor }: { editor: BudgetEditor }) {
  const { label, subject, page } = editor;
  const notes = ["costHint", "costTypes", "precheckHint", "amountHint", "excluded", "priceNote", "freePass", "recoverHint"];
  if (subject.target.kind === "session") notes.unshift("costHistory");
  return <details className="explain" open={page.details} onToggle={e => page.expand(e.currentTarget.open)}>
    <summary tabIndex={editor.busy ? -1 : 0}><Info size={15} aria-hidden />{label("counting")}
      <span className="grow" /><ChevronDown size={14} aria-hidden />
    </summary>
    <div>{notes.map(key => <p key={key}>{label(key)}</p>)}</div>
  </details>;
}

function Main({ editor }: { editor: BudgetEditor }) {
  const { t, label, subject, page, busy, ready, ask, related, undo } = editor;
  const { binding, current: b, draft, change, errors, dirty, outdated, success } = page;
  if (editor.invalid) return <>
    <div className="subject"><span className="clip" title={subject.name}>{subject.name}</span></div>
    <Notice tone="danger" icon={TriangleAlert}>{label("association")}</Notice>
    {dirty && <BudgetFields t={t} draft={draft} errors={errors} onChange={change} disabled />}
  </>;
  if (!b) {
    if (binding.phase === "loading") return <div className="load" role="status">
      <LoaderCircle className="spinner" size={16} aria-hidden />{label("loading")}…</div>;
    const failure = binding.reason === "missing" ? "notFound" : binding.notice?.event === "blocked" && binding.notice.reason === "storage" ? "recordError" :
      binding.phase === "unavailable" || binding.reason === "disabled" ? "disabledHint" : "readError";
    return <>
      <Notice tone="danger" icon={TriangleAlert}>{label(failure)}</Notice>
      {dirty && binding.reason !== "missing" && <BudgetFields t={t} draft={draft} errors={errors} onChange={change} disabled />}
    </>;
  }

  const { target: { kind }, name, related: link } = subject;
  const date = b.since ? new Date(b.since).toLocaleString(label("locale"), {
    year: "numeric", month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
  }) : undefined;
  const message = projected(editor, b);
  return <>
    <div className="subject">
      {kind !== "background" && <span className="clip" title={name}>{name}</span>}
      {date && <span>{label("since", { date })}</span>}
    </div>
    {started(b) ? <Balance b={b} label={label} /> :
      <div className="not-started"><Wallet size={18} aria-hidden /><div>
        <strong>{label("notStarted")}</strong><p className="hint">{label("notStartedHint")}</p>
      </div></div>}
    {success && <Notice tone="done" icon={CircleCheck}>{label("newCycle")}</Notice>}
    <AccountNotices editor={editor} b={b} />
    {gap(b) > 0 && <div className="ack">
      <span>{label("unpricedCount", { n: gap(b) })}</span>
      <button type="button" className="secondary" data-testid="budget-acknowledge" onClick={() => ask("acknowledge")}
        disabled={dirty || outdated || !ready || !!b.pending} title={dirty ? label("unsaved") : undefined}>
        {label("reviewGap")}
      </button>
    </div>}
    <BudgetFields t={t} draft={draft} onChange={change} errors={errors} disabled={busy} />
    {message && <p role="status" className="hint warning">{label(message)}</p>}
    <div className="convention">
      <div><p className="hint">{label("sameUnit")}</p><p className="hint">{label("overHint")}</p></div>
      {dirty && !outdated && <button type="button" className="flat undo" data-testid="budget-undo" onClick={undo}>{label("undo")}</button>}
    </div>
    {kind === "automation" && <p className="hint">{label(link ? "autoHint" : "chooseLater")}</p>}
    {kind === "background" && <p className="hint">{label("backgroundHint")}</p>}
    {link && <div className="related">
      <LinkedBudget t={t} target={link.target} extra={link.target.kind === "background" ? undefined : link.name}
        label={label(link.target.kind === "background" ? "shared" : link.target.kind === "automation" ? "autoBudget" :
          kind === "automation" ? "sessionLink" : "chatBudget")}
        testId="budget-related" onClick={related} disabled={!ready} />
      <p className="hint">{label("scopeHint")}</p>
    </div>}
    <Help editor={editor} />
  </>;
}

export function BudgetContents({ editor }: { editor: BudgetEditor }) {
  const { mode, page, subject, label, t } = editor;
  const { current: b, draft } = page;
  if (mode.kind === "discard") return <>{mode.drafts?.map((name, i) =>
    <div className="confirm-name" key={i}>{name}</div>)}</>;
  if (mode.kind === "budget" || !b) return <Main editor={editor} />;
  if (mode.kind === "conflict") return <>
    <Balance b={b} label={label} />
    <div className="compare">
      <div><strong>{label("newer")}</strong><PolicySummary t={t} policy={b.policy} /></div>
      <div><strong>{label("draft")}</strong>
        <dl className="budget-totals">
          <dt>{label("warnLabel")}</dt><dd>{draft.warnEnabled ? draft.warnAt || label("needsInput") : label("disabled")}</dd>
          <dt>{label("limitLabel")}</dt><dd>{draft.stopEnabled ? draft.stopAt || label("needsInput") : label("disabled")}</dd>
        </dl>
      </div>
    </div>
  </>;

  const Icon = { session: MessagesSquare, automation: CalendarClock, background: Server }[subject.target.kind];
  return <>
    <div className="confirm-name"><Icon size={16} aria-hidden />{subject.name}</div>
    <dl className="budget-totals">
      <dt>{label("known")}</dt><dd>{b.amount}</dd>
      <dt>{label("coverage")}</dt><dd>{coverage(b, label)}{b.unknown > 0 && " · " + label("unknownN", { n: b.unknown })}</dd>
    </dl>
    {mode.kind === "acknowledge" ? <>
      <Notice tone="warning" icon={TriangleAlert}>{label("ackReview", { n: gap(b) })}</Notice>
      <p>{label("ackEffect")}</p>
      <p className="hint">{label(b.blocked === "limit" ? "ackStillBlocked" : "ackOther")}</p>
    </> : <>
      {mode.kind === "reset" ? <p>{label("resetInfo")}</p> :
        <Notice tone="warning" icon={TriangleAlert}>{label("turnOffEffect")}</Notice>}
      <PolicySummary t={t} policy={mode.policy} />
      <p className="hint">{label(mode.kind === "reset" ? "archiveInfo" : "ackOther")}</p>
    </>}
  </>;
}

export function BudgetError({ editor }: { editor: BudgetEditor }) {
  const { page, mode, label } = editor;
  if (!page.current || mode.kind !== "budget" || !(page.outdated || page.error)) return null;
  const retry = !page.outdated && page.error === "unknownSave" && <button type="button" className="flat"
    data-testid="budget-retry" disabled={editor.busy} onClick={editor.retry}>{label("reload")}</button>;
  return <div className="modal-error"><Notice tone="danger" icon={CircleAlert} action={retry}>
    {label(page.outdated ? "staleHint" : page.error)}
  </Notice></div>;
}

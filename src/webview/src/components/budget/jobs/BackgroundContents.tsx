import { CircleAlert, Folder, TriangleAlert } from "lucide-react";
import { useId } from "react";
import type { BudgetPolicy } from "../../../../../shared/budgetIpc";
import type { BudgetBinding, BudgetDraft, BudgetErrors, BudgetSubject, BudgetTranslate } from "../contracts";
import { BudgetFields } from "../dialog/BudgetFields";
import { validateBudgetDraft } from "../dialog/budgetForm";
import { LinkedBudget, PolicySummary } from "../dialog/BudgetSummary";
import type { Receipt } from "./backgroundJob";

interface Common {
  t: BudgetTranslate;
  shared: BudgetBinding;
  background: BudgetSubject;
  open: (subject: BudgetSubject) => void;
}

function Workspace({ t, root }: { t: BudgetTranslate; root: string }) {
  return <div className="bj-location">
    <Folder size={15} aria-hidden />{t("budget.jobs.workspace")}
    <code>{root || t("budget.jobs.scratch")}</code>
  </div>;
}

export interface JobForm {
  prompt: string;
  draft: BudgetDraft;
  errors: BudgetErrors & { prompt?: string };
}

export function BackgroundForm({ t, root, background, open, form, change }: Omit<Common, "shared"> & {
  root: string; form: JobForm; change: (values: JobForm) => void;
}) {
  const id = useId();
  const { draft, errors, prompt } = form;
  const label = (key: string) => t("budget.jobs." + key);
  return <>
    <Workspace t={t} root={root} />
    <LinkedBudget t={t} target={background.target} label={label("shared")} onClick={() => open(background)} />
    <div className="bj-group">
      <label htmlFor={id}>{label("prompt")}</label>
      <textarea id={id} rows={3} data-background-field="prompt" className="scrollbar-thin" value={prompt}
        placeholder={label("promptHint")} aria-invalid={!!errors.prompt}
        aria-describedby={errors.prompt ? id + "-error" : undefined}
        onChange={(event) => change({ ...form, prompt: event.target.value, errors: { ...errors, prompt: undefined } })} />
      {errors.prompt && <p id={id + "-error"} role="alert" className="bj-error">{t(errors.prompt)}</p>}
    </div>
    <div className="bj-group bj-policy">
      <strong>{label("jobPolicy")}</strong>
      <small>{label("backgroundPolicyHint")}</small>
      <BudgetFields t={t} draft={draft} errors={errors} compact onChange={(next) => {
        change({ ...form, draft: next, errors: { prompt: errors.prompt } });
      }} />
      {validateBudgetDraft(draft).policy?.stopAt === 0 && <small role="status" className="bj-warning">
        {label("stopZero")}
      </small>}
      <small>{label("sameUnit")}</small>
    </div>
  </>;
}

export function BackgroundReview({ t, background, root, policy, prompt, busy }: Omit<Common, "open" | "shared"> & {
  root: string; policy: BudgetPolicy; prompt: string; busy: boolean;
}) {
  const label = (key: string) => t("budget.jobs." + key);
  return <>
    <p className="bj-preview scrollbar-thin" tabIndex={busy ? -1 : 0}>{prompt}</p>
    <Workspace t={t} root={root} />
    <p className="bj-risk"><TriangleAlert size={15} aria-hidden />{label("jobRisk")}</p>
    <LinkedBudget t={t} target={background.target} label={label("shared")} />
    <strong>{label("jobBudget")}</strong>
    <PolicySummary t={t} policy={policy} />
    <small>{label("scopeHint")}</small>
  </>;
}

export function BackgroundReceipt({ t, open, shared, background, receipt, session, name }: Common & {
  receipt: Receipt; session: BudgetBinding; name: string;
}) {
  const label = (key: string) => t("budget.jobs." + key);
  const subject: BudgetSubject = { target: { kind: "session", id: receipt.sessionId }, name, related: background };
  const blocked = [session.notice, shared.notice].find((notice) => notice?.event === "blocked" &&
    notice.source?.kind === "background" && notice.source.sessionId === receipt.sessionId &&
    (notice.target.kind === "background" || notice.target.kind === "session" && notice.target.id === receipt.sessionId));
  const pending = session.budget?.pending ? "jobBudget" : shared.budget?.pending ? "shared" : undefined;
  return <>
    <p>{label("receiptHint")}</p>
    <div className="bj-group">
      <LinkedBudget t={t} target={subject.target} label={label("jobBudget")} extra={name} onClick={() => open(subject)} />
      <LinkedBudget t={t} target={background.target} label={label("shared")} onClick={() => open(background)} />
      <small>{label("scopeHint")}</small>
    </div>
    {blocked && <p role="alert" className="bj-risk">
      <CircleAlert size={16} aria-hidden />
      {label(blocked.reason === "limit" || blocked.reason === "price" || blocked.reason === "unknown" ? "blocked" : "storage")}
      {" · "}{label(blocked.target.kind === "background" ? "shared" : "jobBudget")}
    </p>}
    {!blocked && pending && <small role="status">{label(pending)} · {label("waitHint")}</small>}
  </>;
}

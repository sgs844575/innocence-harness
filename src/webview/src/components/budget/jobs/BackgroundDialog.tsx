import * as Dialog from "@radix-ui/react-dialog";
import { ArrowUpRight, CircleAlert, CircleCheck, LoaderCircle, Play, Server, TriangleAlert, X } from "lucide-react";
import { useLayoutEffect, useRef, useState } from "react";
import type { BudgetPolicy } from "../../../../../shared/budgetIpc";
import type { Session } from "../../../../../shared/ipc";
import { api } from "../../../lib/ipc";
import { useDraftClose } from "../../ui/useDraftClose";
import type { BackgroundDialogProps, BudgetSubject } from "../contracts";
import { BudgetDialog } from "../dialog/BudgetDialog";
import { createBudgetDraft, validateBudgetDraft } from "../dialog/budgetForm";
import { useBudget } from "../state/BudgetProvider";
import { BackgroundForm, BackgroundReceipt, BackgroundReview, type JobForm } from "./BackgroundContents";
import { backgroundOptions, confirmedReceipt, receiptSession, type Receipt } from "./backgroundJob";
import "./jobs.css";

type Step =
  | { page: "edit" }
  | { page: "discard"; manage: boolean; proceed?: () => void }
  | { page: "confirm"; root: string; policy: BudgetPolicy; revision: number }
  | { page: "receipt"; receipt: Receipt; root: string }
  | { page: "unconfirmed" };

const heading = { edit: "createJob", confirm: "jobAsk", receipt: "submitted", discard: "discardTitle", unconfirmed: "jobError" };
const symbols = { edit: Server, confirm: Server, receipt: CircleCheck, discard: CircleAlert, unconfirmed: TriangleAlert };
const cancel = { edit: "cancel", confirm: "cancel", receipt: "done", discard: "keep", unconfirmed: "checkChats" };
const action = { edit: "jobBefore", confirm: "startJob", receipt: "opened", discard: "discard" };
const button = { edit: "review", confirm: "start", receipt: "open", discard: "discard" };

export function BackgroundDialog({ t, workspaceRoot, onClose, onOpenSession, onManageModels }: BackgroundDialogProps) {
  const [step, setStep] = useState<Step>({ page: "edit" });
  const [form, setForm] = useState<JobForm>(() => ({ prompt: "", draft: createBudgetDraft(), errors: {} }));
  const [nested, show] = useState<BudgetSubject>();
  const [busy, lock] = useState(false);
  const [missing, fail] = useState(false);
  const opener = useRef(document.activeElement);
  const active = useRef(false);
  const locked = useRef(false);
  const closing = useRef(false);
  const focus = useRef("");
  const offset = useRef(0);
  const panel = useRef<HTMLDivElement>(null);
  const body = useRef<HTMLDivElement>(null);
  const sessions = useRef<Session[] | undefined>(undefined);
  const { page } = step;
  const shared = useBudget({ kind: "background" });
  const session = useBudget(step.page === "receipt" ? { kind: "session", id: step.receipt.sessionId } : undefined);
  const label = (key: string) => t("budget.jobs." + key);
  const background: BudgetSubject = { target: { kind: "background" }, name: label("shared") };
  const root = workspaceRoot.trim();
  const dirty = !!form.prompt || form.draft.warnEnabled || form.draft.stopEnabled;
  const stale = step.page !== "confirm" ? undefined : step.root !== root ? "staleWorkspace" :
    shared.budget?.revision !== step.revision ? "staleBudget" : undefined;
  const ready = shared.phase === "ready" && !shared.saving && !!shared.budget;
  const blocked = busy || ((page === "confirm" || page === "edit") && (!ready || !!stale));
  const Icon = symbols[page];

  useLayoutEffect(() => {
    active.current = true;
    return () => { active.current = false; };
  }, []);

  useLayoutEffect(() => {
    if (page === "receipt") return api.onSessionsChanged?.((rows) => { sessions.current = rows; });
  }, [page]);

  useDraftClose(true, (proceed) => {
    if (locked.current || closing.current) return;
    show(undefined);
    if (dirty && (page === "edit" || page === "confirm" || page === "discard")) {
      next({ page: "discard", manage: false, proceed });
    } else {
      exit();
      proceed();
    }
  }, 1);

  function placeFocus() {
    if (locked.current) return panel.current?.focus({ preventScroll: true });
    const first = page === "edit" ? '[data-background-field="prompt"]' : '[data-background-action="cancel"]';
    const selector = focus.current;
    if (body.current) body.current.scrollTop = page === "edit" || page === "receipt" ? offset.current : 0;
    const field = selector && panel.current?.querySelector<HTMLElement>(selector + ":enabled");
    (field || panel.current?.querySelector<HTMLElement>(first))?.focus({ preventScroll: true });
  }

  useLayoutEffect(() => {
    if (!nested) placeFocus();
  }, [step, busy, nested]);

  function next(value: Step, field = "") {
    if (page === "edit" && body.current) offset.current = body.current.scrollTop;
    if (value.page === "receipt") offset.current = 0;
    focus.current = field;
    setStep(value);
  }

  function exit(manage = false) {
    if (closing.current || locked.current) return;
    closing.current = true;
    onClose();
    if (manage) onManageModels?.();
  }

  function leave(manage = false) {
    if (locked.current || closing.current) return;
    if (page === "edit" && dirty) next({ page: "discard", manage });
    else if (page === "confirm" || page === "discard") {
      next({ page: "edit" }, page === "confirm" ? '[data-background-action="review"]' : "");
    } else exit(manage);
  }

  function open(subject: BudgetSubject) {
    if (locked.current || closing.current) return;
    offset.current = body.current?.scrollTop ?? 0;
    focus.current = '[data-budget-scope="' + subject.target.kind + '"]';
    show(subject);
  }

  function review() {
    if (!ready || !shared.budget) return;
    const { errors, policy } = validateBudgetDraft(form.draft);
    const prompt = form.prompt.trim() ? undefined : "budget.jobs.promptRequired";
    if (prompt || !policy) {
      setForm({ ...form, errors: { ...errors, prompt } });
      const selector = prompt ? '[data-background-field="prompt"]' :
        '[data-budget-field="' + (errors.warnAt ? "warnAt" : "stopAt") + '"]';
      panel.current?.querySelector<HTMLElement>(selector)?.focus();
      return;
    }
    next({ page: "confirm", policy, root, revision: shared.budget.revision });
  }

  async function proceed() {
    if (locked.current || blocked || closing.current) return;
    if (step.page === "discard") {
      exit(step.manage);
      step.proceed?.();
      return;
    }
    if (step.page === "edit") return review();
    if (step.page === "unconfirmed") return;
    locked.current = true;
    lock(true);
    fail(false);
    try {
      if (step.page === "confirm") {
        const value = await api.startBackgroundJob(form.prompt, backgroundOptions(step.root, step.policy));
        const receipt = confirmedReceipt(value);
        if (active.current) next(receipt ? { page: "receipt", receipt, root: step.root } : { page: "unconfirmed" });
      } else {
        const before = sessions.current;
        const rows = await api.listSessions();
        if (!active.current) return;
        const fresh = sessions.current !== before && sessions.current ? sessions.current : rows;
        const current = receiptSession(fresh, step.receipt, step.root);
        if (current) onOpenSession(current.id);
        else fail(true);
      }
    } catch {
      if (!active.current) return;
      if (step.page === "confirm") next({ page: "unconfirmed" });
      else fail(true);
    } finally {
      locked.current = false;
      if (active.current) lock(false);
    }
  }

  if (nested) return <BudgetDialog t={t} subject={nested} onClose={() => show(undefined)}
    onManageModels={onManageModels && (() => { show(undefined); leave(true); })} />;

  return <Dialog.Root open onOpenChange={(value) => { if (!value) leave(); }}>
    <Dialog.Portal>
      <Dialog.Overlay className="fixed inset-0 z-50 bg-(--color-markdown-table-backdrop)"
        onMouseDown={(event) => event.preventDefault()} />
      <Dialog.Content ref={panel} data-testid="background-dialog" data-budget-dialog="" data-page={page}
        aria-modal="true" aria-busy={busy} aria-describedby={undefined}
        className="bj-dialog" onInteractOutside={(event) => event.preventDefault()}
        onOpenAutoFocus={(event) => { event.preventDefault(); placeFocus(); }}
        onCloseAutoFocus={(event) => {
          event.preventDefault();
          if (closing.current && opener.current instanceof HTMLElement && opener.current.isConnected &&
              document.activeElement === document.body) opener.current.focus({ preventScroll: true });
        }}
        onEscapeKeyDown={(event) => {
          if (locked.current || event.repeat || event.isComposing || event.keyCode === 229) event.preventDefault();
        }}
        onClickCapture={(event) => {
          if (event.detail > 1 && event.target instanceof Element && event.target.closest("button")) {
            event.preventDefault();
            event.stopPropagation();
          }
        }}
        onKeyDownCapture={(event) => {
          if (event.repeat && (event.key === "Enter" || event.key === " ") &&
              event.target instanceof Element && event.target.closest("button")) event.preventDefault();
        }}>
        <header>
          <Icon size={18} aria-hidden />
          <Dialog.Title>{label(heading[page])}</Dialog.Title>
          <button type="button" className="bj-button bj-close" disabled={busy} onClick={() => leave()}
            aria-label={label("close")}><X size={16} aria-hidden /></button>
        </header>
        {page !== "discard" && <div ref={body} role="region" aria-label={label(heading[page])}
          className="bj-body scrollbar-thin" tabIndex={busy ? -1 : 0}>
          <fieldset disabled={busy}>
            {step.page === "edit" && <BackgroundForm t={t} root={root} background={background}
              open={open} form={form} change={setForm} />}
            {step.page === "confirm" && <BackgroundReview t={t} root={step.root} policy={step.policy}
              background={background} prompt={form.prompt} busy={busy} />}
            {step.page === "receipt" && <BackgroundReceipt t={t} receipt={step.receipt} session={session}
              shared={shared} background={background} open={open} name={form.prompt.trim().split("\n")[0]!.slice(0, 40)} />}
            {page === "unconfirmed" && <p className="bj-risk" role="alert">
              <TriangleAlert size={15} aria-hidden />{label("unconfirmed")}</p>}
          </fieldset>
        </div>}
        {!busy && (stale || missing) && <p className="bj-error bj-alert" role="alert">{label(stale ?? "gone")}</p>}
        {page === "edit" && shared.phase === "failed" && <div role="alert" className="bj-error bj-alert">
          {label("unavailable")} <button type="button" className="bj-button bj-secondary" onClick={() => {
            panel.current?.querySelector<HTMLElement>("textarea")?.focus();
            shared.refresh();
          }}>{label("retry")}</button>
        </div>}
        <footer>
          <button type="button" className="bj-button bj-secondary" data-background-action="cancel"
            disabled={busy} onClick={() => leave()}>{label(cancel[page])}</button>
          {page !== "unconfirmed" && <button type="button"
            className={"bj-button " + (page === "discard" ? "bj-critical" : "bj-primary")}
            data-background-action={button[page]} disabled={blocked} onClick={() => void proceed()}>
            {busy ? <><LoaderCircle size={15} className="bj-spin" aria-hidden />
              <span role="status">{label(page === "confirm" ? "starting" : "opening")}</span></> : <>
              {page === "confirm" && <Play size={14} aria-hidden />}
              {page === "receipt" && <ArrowUpRight size={14} aria-hidden />}
              {label(action[page])}
            </>}
          </button>}
        </footer>
      </Dialog.Content>
    </Dialog.Portal>
  </Dialog.Root>;
}

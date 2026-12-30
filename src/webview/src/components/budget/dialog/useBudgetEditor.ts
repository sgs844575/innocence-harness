import { useLayoutEffect, useRef, useState } from "react";
import type { BudgetAutomationCheck, BudgetPolicy, BudgetSummary, BudgetTarget } from "../../../../../shared/budgetIpc";
import { useDraftClose } from "../../ui/useDraftClose";
import type { BudgetDialogProps, BudgetDraft, BudgetSubject } from "../contracts";
import { useBudget } from "../state/BudgetProvider";
import { createBudgetDraft, labels, validateBudgetDraft } from "./budgetForm";

type Change = "reset" | "acknowledge" | "remove";
type Mode = { kind: "budget" } | { kind: "discard"; proceed: () => void; drafts?: string[] }
  | { kind: "conflict"; revision: number } | { kind: Change; revision: number; policy: BudgetPolicy };

function checkFor(target: BudgetTarget, expected?: BudgetAutomationCheck) {
  if (!expected) return;
  const { session, ...definition } = expected;
  if (target.kind === "automation" && target.id === definition.id) return definition;
  if (target.kind === "session" && target.id === session?.id &&
      (definition.targetSessionId === undefined || definition.targetSessionId === target.id)) return expected;
}

function same(a: BudgetDraft, b: BudgetDraft) {
  return a.warnAt === b.warnAt && a.stopAt === b.stopAt && a.warnEnabled === b.warnEnabled && a.stopEnabled === b.stopEnabled;
}

function usePage(target?: BudgetTarget) {
  const binding = useBudget(target);
  const [edit, setEdit] = useState<{ base: BudgetSummary; draft: BudgetDraft }>();
  const [forced, stale] = useState(false);
  const [checked, check] = useState(false);
  const [error, fail] = useState("");
  const [success, done] = useState(false);
  const [details, expand] = useState(false);
  const current = binding.budget;
  const original = edit?.base ?? current;
  const draft = edit?.draft ?? createBudgetDraft(original?.policy);
  const validation = validateBudgetDraft(draft);
  const outdated = forced || (!!edit && !!current && edit.base.revision !== current.revision);
  function clear(keep = false) {
    setEdit(keep && current && edit && !same(draft, createBudgetDraft(current.policy)) ? { base: current, draft } : undefined);
    stale(false); fail(""); check(false); done(false);
  }
  function change(next: BudgetDraft) {
    if (!original) return;
    const before = createBudgetDraft(original.policy);
    setEdit(same(next, before) && !outdated ? undefined : { base: original, draft: next });
    fail(""); done(false);
  }
  return {
    binding, current, draft, dirty: !!edit, outdated, clear, change, stale, check, error, fail, done, success,
    details, expand, validation, errors: checked ? validation.errors : {},
  };
}

export function useBudgetEditor(props: BudgetDialogProps) {
  const { t, subject, onClose, onManageModels, automation } = props;
  const [linked, link] = useState<BudgetSubject>();
  const [revoked, revoke] = useState(false);
  const lost = useRef(false);
  const expectedAutomation = checkFor((linked ?? subject).target, automation?.expected);
  const unavailable = revoked || (automation && (!expectedAutomation || automation.phase === "invalid"));
  const main = usePage(unavailable ? undefined : subject.target);
  // 从关联行切入时保留同一个订阅，避免按钮卸载先清掉读数，令刚聚焦的开关随之卸载。
  const child = usePage(unavailable ? undefined : linked?.target ?? (main.current ? subject.related?.target : undefined));
  const invalid = unavailable || (!!automation && (main.binding.reason === "missing" || child.binding.reason === "missing"));
  const page = linked ? child : main;
  const { current, binding, dirty, outdated } = page;
  const [mode, show] = useState<Mode>({ kind: "budget" });
  const [writing, setWriting] = useState(false);
  const lock = useRef(false);
  const mounted = useRef(false);
  const root = useRef<HTMLDivElement>(null);
  const scroll = useRef<HTMLDivElement>(null);
  const mainScroll = useRef(0);
  const previous = useRef({ y: 0, focus: "cancel" });
  const focus = useRef({ field: "open", y: 0, screen: "budget" });
  const busy = writing || binding.saving;
  const ready = !invalid && automation?.phase !== "checking" && binding.phase === "ready" && !!current;
  const label = labels(t);

  useLayoutEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  function go(next: Mode, field: string, y = 0) {
    focus.current = { field, y, screen: next.kind };
    show(next);
  }
  function push(next: Mode, from: string) {
    previous.current = { focus: from, y: scroll.current?.scrollTop ?? 0 };
    go(next, next.kind === "conflict" ? "keep" : "cancel");
  }
  function back(field = previous.current.focus) {
    go({ kind: "budget" }, field, previous.current.y);
  }
  function closePage() {
    if (!linked) return onClose();
    child.clear();
    child.expand(false);
    link(undefined);
    go({ kind: "budget" }, "related", mainScroll.current);
  }
  function origin() {
    const active = document.activeElement as HTMLElement | null;
    if (!active || !root.current?.contains(active)) return "cancel";
    return active.dataset.budgetField ?? active.closest<HTMLElement>("[data-testid]")?.dataset.testid?.replace("budget-", "") ?? "cancel";
  }
  function leave() {
    if (busy || lock.current) return;
    if (mode.kind !== "budget") return back();
    if (!dirty) return closePage();
    push({ kind: "discard", proceed: closePage }, origin());
  }
  function external(proceed: () => void, from: string) {
    if (busy || lock.current) return;
    const exit = () => { onClose(); proceed(); };
    if (!main.dirty && !child.dirty) return exit();
    const drafts = [...(main.dirty ? [subject.name] : []), ...(child.dirty && linked ? [linked.name] : [])];
    const discard: Mode = { kind: "discard", proceed: exit, drafts };
    if (mode.kind === "budget") push(discard, from);
    else go(discard, "cancel");
  }
  useDraftClose(true, next => external(next, origin()), 2);

  // 已失效的关联只能退出，保留两层草稿与放弃确认。新的通知或核对账本不能重签旧关联。
  useLayoutEffect(() => {
    if (!invalid) return;
    lost.current = true;
    revoke(true);
    if (!busy && mode.kind !== "discard") go({ kind: "budget" }, "cancel");
  }, [invalid, busy]);

  // 只有核对过的版本能继续确认。异步变动后回到编辑面，保留原输入。
  useLayoutEffect(() => {
    if (invalid || busy || !("revision" in mode)) return;
    if (current && current.revision === mode.revision) return;
    page.stale(true);
    back(current ? "compare" : "cancel");
  }, [invalid, busy, mode, current]);

  async function write(policy: BudgetPolicy, action?: Change) {
    if (busy || lock.current || !ready || !current || outdated) return;
    if (action && action !== "remove" && (dirty || current.pending)) return;
    lock.current = true;
    setWriting(true);
    let result;
    try {
      result = await binding.update({
        ...(expectedAutomation && { expectedAutomation }),
        policy, expectedRevision: current.revision, ...(action && action !== "remove" ? { action } : {}),
      });
    } catch { /* 只展示安全的保存结果。 */ }
    if (!mounted.current) return;
    lock.current = false;
    setWriting(false);
    if (lost.current || result?.ok === false && result.reason === "association") {
      revoke(true);
      return go({ kind: "budget" }, "cancel");
    }
    if (result?.ok) {
      page.clear();
      if (!action || action === "remove") return closePage();
      page.done(action === "reset");
      return go({ kind: "budget" }, "cancel");
    }
    if (result?.reason === "stale" || result?.reason === "busy") {
      page.stale(true);
      go({ kind: "budget" }, "compare");
      binding.refresh();
      return;
    }
    page.fail(result?.reason === "missing" ? "notFound" : "unknownSave");
    go({ kind: "budget" }, action && action !== "remove" ? "cancel" : "save");
    if (result?.reason === "missing" || result?.reason === "disabled") binding.refresh();
  }

  function save() {
    if (busy || !ready || !current || outdated || !dirty) return;
    const { policy, errors } = page.validation;
    if (!policy) {
      page.check(true);
      const field = errors.warnAt ? "warnAt" : "stopAt";
      root.current?.querySelector<HTMLInputElement>('[data-budget-field="' + field + '"]')?.focus();
      return;
    }
    if (current.policy.stopAt !== null && policy.stopAt === null)
      return push({ kind: "remove", revision: current.revision, policy }, "save");
    void write(policy);
  }

  function ask(kind: "reset" | "acknowledge") {
    if (!ready || !current || current.pending || busy || outdated || dirty) return;
    push({ kind, revision: current.revision, policy: current.policy }, kind);
  }
  function confirm(keep = false) {
    if (busy || lock.current || mode.kind === "budget") return;
    if (mode.kind === "discard") return mode.proceed();
    if (!ready || !current || current.revision !== mode.revision) return;
    if (mode.kind === "conflict") {
      page.clear(keep);
      return back("open");
    }
    void write(mode.policy, mode.kind);
  }

  function focusTarget() {
    if (!root.current) return;
    if (busy) return root.current.focus({ preventScroll: true });
    const { field, y, screen } = focus.current;
    if (!field || screen !== mode.kind) return;
    if (scroll.current) scroll.current.scrollTop = y;
    const node = field === "open" ? root.current.querySelector<HTMLElement>('[role="switch"]') :
      root.current.querySelector<HTMLElement>('[data-testid="budget-' + field + '"],[data-budget-field="' + field + '"]');
    const control = node?.matches("input,button,summary") ? node : node?.querySelector<HTMLElement>("button");
    const target = control && !control.matches(":disabled") ? control :
      root.current.querySelector<HTMLElement>('[data-testid="budget-cancel"]');
    target?.focus({ preventScroll: true });
    target?.scrollIntoView?.({ block: "nearest" });
    if (binding.phase !== "loading" || (current && target === control)) focus.current.field = "";
  }
  useLayoutEffect(focusTarget);

  return {
    t, label, page, mode, busy, ready, invalid, root, scroll, focusTarget, leave, ask, save, confirm,
    subject: linked ?? subject,
    manage: onManageModels ? () => external(onManageModels, "manage") : undefined,
    compare() { if (current && ready) push({ kind: "conflict", revision: current.revision }, "compare"); },
    undo() { page.clear(); go({ kind: "budget" }, "open"); },
    related() {
      if (!subject.related || linked || busy || !ready) return;
      mainScroll.current = scroll.current?.scrollTop ?? 0;
      link(subject.related);
      go({ kind: "budget" }, "open");
    },
    retry() { page.fail(""); focus.current = { field: "open", y: 0, screen: "budget" }; binding.refresh(); },
  };
}

export type BudgetEditor = ReturnType<typeof useBudgetEditor>;

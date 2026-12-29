import { useLayoutEffect, useRef, useState } from "react";
import type { AutomationCandidate, AutomationDefinition, AutomationSaveRequest } from "../../../../../shared/automationIpc";
import { api } from "../../../lib/ipc";
import type { AutomationEditorProps, LeaveGuard } from "../contracts";
import { applyCandidate, chatIssue, createDraft, needsConfirmation, prepareSave, type Draft } from "./automationDraft";
import { useAutomationClose } from "../navigation/useAutomationClose";
import { useAutomationDestination } from "../useAutomationDestination";
import { useDraftGeneration } from "./useDraftGeneration";
import { editorVersions, sameSnapshot, type VersionRead } from "./editorVersions";
import { labels } from "./editorText";

type Modal =
  | { mode: "generate" }
  | { mode: "candidate"; candidate: AutomationCandidate }
  | { mode: "preview"; request: AutomationSaveRequest }
  | { mode: "latest"; item: AutomationDefinition }
  | { mode: "discard" }
  | { mode: "stop"; runId: string };
type Busy = "saving" | "checking";

function focus(root: HTMLElement, field: string) {
  const find = (key: string) => root.querySelector<HTMLElement>('[data-editor-field="' + key + '"]');
  const node = find(field) ?? (field === "chat" ? find("target") : null);
  const target = node?.matches("button,input,textarea,[tabindex]") ? node : node?.querySelector<HTMLElement>("button:enabled");
  target?.focus();
  target?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
}

export function useAutomationEditor({ item, generate, sessions, t, guardRef, onBack, onSaved }: AutomationEditorProps) {
  const [base, setBase] = useState(item);
  const [original, setOriginal] = useState(() => createDraft(item, sessions));
  const [draft, setDraft] = useState(original);
  const [checked, setChecked] = useState(false);
  const [feedback, setFeedback] = useState("");
  const [remote, setRemote] = useState<VersionRead>();
  const [modal, show] = useState<Modal | undefined>(generate && !item?.loop ? { mode: "generate" } : undefined);
  const generation = useDraftGeneration(modal?.mode === "generate");
  const [operation, setBusy] = useState<Busy>();
  const busy = generation.generating ? "generating" : operation;
  const locked = useRef(false);
  const mounted = useRef(false);
  const departing = useRef<() => void>(null);
  const root = useRef<HTMLDivElement>(null);
  const pendingFocus = useRef<string>(modal ? "" : "name");
  const opener = useRef("generate");
  const retryFocus = useRef(false);
  const { live, latest } = editorVersions(base, item, remote);
  const latestRef = useRef(latest);
  const selected = draft.target === "session" && !chatIssue(draft, live, sessions)
    ? sessions.targets.find(c => c.value === draft.chat) : undefined;
  const verification = useAutomationDestination(selected);
  const dirty = JSON.stringify(draft) !== JSON.stringify(original);
  useAutomationClose(dirty || !!busy || !!modal, guardRef);
  const errors = checked ? prepareSave(draft, live, sessions).errors : {};
  const issue = feedback === "deleted" || feedback === "staleRead" ? feedback :
    latest ? "changed" : feedback || (Object.keys(errors).length ? "invalid" : "");
  const saveBlocked = !!busy || !!latest || issue === "deleted" || issue === "staleRead" || verification.phase !== "ready";

  useLayoutEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; departing.current = null; };
  }, []);
  useLayoutEffect(() => {
    latestRef.current = latest;
    if (!operation && modal?.mode === "latest" && !sameSnapshot(modal.item, latest)) {
      pendingFocus.current = "compare";
      show(undefined);
    }
  }, [latest, modal, operation]);
  useLayoutEffect(() => {
    // 首次订阅可能晚于打开编辑页，第一次取得身份后不再跟随同编号替换。
    if (!draft.chat || draft.selected !== undefined || sessions.phase !== "ready") return;
    const selected = sessions.targets.find(c => c.value === draft.chat) ?? null;
    setDraft({ ...draft, selected });
    if (draft.chat === original.chat && original.selected === undefined) setOriginal({ ...original, selected });
  }, [draft, original, sessions]);
  useLayoutEffect(() => {
    if (!guardRef) return;
    guardRef.current = leave;
    return () => { if (guardRef.current === leave) guardRef.current = null; };
  });
  useLayoutEffect(() => {
    if (modal || !root.current) return;
    if (busy) { root.current.focus({ preventScroll: true }); return; }
    if (retryFocus.current && verification.phase !== "checking") {
      retryFocus.current = false;
      if (document.activeElement === document.body) focus(root.current, verification.phase === "failed" ? "verify" : "chat");
    }
    if (pendingFocus.current) focus(root.current, pendingFocus.current);
    pendingFocus.current = "";
  });

  function change(patch: Partial<Draft>, move?: string) {
    if (locked.current || modal) return;
    if (move) pendingFocus.current = move;
    setDraft(prev => ({ ...prev, ...patch }));
    if (feedback !== "staleRead" && feedback !== "deleted") setFeedback("");
  }

  function open(next: Modal, from: string) {
    if (locked.current) return;
    opener.current = from;
    show(next);
  }

  function dismiss(returnTo = opener.current) {
    if (locked.current) return;
    departing.current = null;
    pendingFocus.current = returnTo;
    generation.cancel();
    show(undefined);
  }

  function proceed(next: () => void) {
    if (guardRef?.current === leave) guardRef.current = null;
    try { next(); }
    finally { if (guardRef && !guardRef.current && mounted.current) guardRef.current = leave; }
  }

  const leave: LeaveGuard = next => {
    if (locked.current || departing.current) return;
    // 主窗先收到继续关闭的回执，随后才能因关闭弹层而撤销草稿登记。
    if (!dirty) {
      proceed(next);
      if (modal) dismiss();
      return;
    }
    generation.cancel();
    departing.current = next;
    const from = document.activeElement?.closest<HTMLElement>("[data-editor-field]")?.dataset.editorField;
    open({ mode: "discard" }, from ?? "name");
  };

  function begin(mode: Busy) {
    locked.current = true;
    setBusy(mode);
  }
  function finish() {
    locked.current = false;
    setBusy(undefined);
  }

  async function refresh(reload?: AutomationDefinition) {
    if (locked.current || !base) return;
    const before = latestRef.current;
    begin("checking");
    try {
      const rows = await api.listAutomations();
      if (!mounted.current) return;
      const found = rows.find(row => row.id === base.id && row.createdAt === base.createdAt);
      if (reload) show(undefined);
      const notified = latestRef.current;
      if (notified && !sameSnapshot(notified, before) && (!found || found.updatedAt <= notified.updatedAt)) {
        setFeedback("");
        pendingFocus.current = "compare";
        return;
      }
      if (!found) {
        setFeedback("deleted");
        pendingFocus.current = "name";
        return;
      }
      if (found.updatedAt < (latestRef.current ?? base).updatedAt) {
        setFeedback("staleRead");
        pendingFocus.current = "retry";
        return;
      }
      setRemote({ source: item, found });
      if (reload && sameSnapshot(reload, found) && sameSnapshot(reload, latestRef.current)) {
        const fresh = createDraft(found, sessions);
        setBase(found);
        setOriginal(fresh);
        setDraft(fresh);
        setFeedback("");
        setChecked(false);
        generation.describe("");
        pendingFocus.current = "name";
      } else if (found.updatedAt > base.updatedAt) {
        setFeedback("");
        pendingFocus.current = "compare";
      } else {
        setFeedback("runChanged");
        pendingFocus.current = "save";
      }
    } catch {
      if (mounted.current) { show(undefined); setFeedback("staleRead"); pendingFocus.current = "retry"; }
    } finally {
      if (mounted.current) finish();
    }
  }

  async function submit(preview = false, confirmedRun?: string) {
    if (locked.current || (modal && modal.mode !== "stop")) return;
    if (modal) dismiss();
    if ((!preview && saveBlocked) || verification.phase !== "ready") {
      const field = issue === "staleRead" ? "retry" : issue === "deleted" ? "name" :
        latest ? "compare" : "verify";
      if (field === "verify" && verification.phase === "checking") retryFocus.current = true;
      if (root.current) focus(root.current, field);
      return;
    }
    setChecked(true);
    const result = prepareSave(draft, live, sessions);
    if (feedback !== "staleRead" && feedback !== "deleted") setFeedback("");
    if (!result.request) {
      pendingFocus.current = Object.keys(result.errors)[0]!;
      if (root.current) focus(root.current, pendingFocus.current);
      return;
    }
    const request = result.request;
    if (verification.destination) request.expectedTarget = verification.destination;
    if (preview) return open({ mode: "preview", request }, "preview");
    if (confirmedRun && confirmedRun !== request.expectedActiveRunId) {
      setFeedback("runChanged");
      pendingFocus.current = "save";
      return;
    }
    if (live?.latestRun && needsConfirmation(live, request) && confirmedRun !== live.latestRun.id)
      return open({ mode: "stop", runId: live.latestRun.id }, "save");

    begin("saving");
    let resultSave;
    try { resultSave = await api.saveAutomation(request); }
    catch { /* 不展示主机异常。 */ }
    if (!mounted.current) return;
    finish();
    if (resultSave?.ok && resultSave.definition?.id && (!base || base.id === resultSave.definition.id)) {
      proceed(() => onSaved(resultSave.definition));
      return;
    }
    const reason = resultSave?.ok === false ? resultSave.reason : undefined;
    if ((reason === "stale" || reason === "runChanged") && base) return refresh();
    if (reason === "target" && selected) verification.retry();
    setFeedback(reason === "target" ? "targetFailed" : reason ? "saveError" : "saveUnknown");
    pendingFocus.current = reason === "target" ? "target" : "save";
  }

  function confirm() {
    if (!modal || locked.current) return;
    switch (modal.mode) {
      case "generate": return void generation.make(candidate => show({ mode: "candidate", candidate }));
      case "candidate":
        setDraft(applyCandidate(draft, modal.candidate));
        setChecked(false);
        if (feedback !== "staleRead" && feedback !== "deleted") setFeedback("applied");
        return dismiss("name");
      case "latest": return void refresh(modal.item);
      case "discard": {
        const next = departing.current;
        if (next) proceed(next);
        dismiss();
        return;
      }
      case "stop": return void submit(false, modal.runId);
    }
  }

  return {
    t, label: labels(t), root, busy, draft, errors, issue, live, latest, modal, change, sessions, refresh,
    retryVerification() { retryFocus.current = true; verification.retry(); },
    verification, saveBlocked, generationError: generation.generationError, unsupported: generation.unsupported,
    prompt: generation.prompt, describe: generation.describe,
    open, dismiss, confirm, back: () => leave(onBack), submit,
  };
}

export type Editor = ReturnType<typeof useAutomationEditor>;

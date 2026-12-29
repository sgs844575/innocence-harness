import { useLayoutEffect, useRef, useState } from "react";
import type { ApprovalCommand, ApprovalResult } from "../../../../shared/pendingApprovalIpc";
import { canReviewApproval, sameApprovalTarget, validApprovalPreview } from "../../state/pendingApproval";
import type { PendingRecoveryItem, PendingRecoveryState } from "../../state/usePendingRecovery";
import { presentItem, type Action, type ApprovalIssue, type Feedback, type Outcome, type Translate } from "./pendingRecoveryModel";

type Preview = Extract<ApprovalResult, { action: "review" }>;
interface Confirmation {
  item: PendingRecoveryItem;
  preview?: Preview;
}

function pick(item: PendingRecoveryItem, index: number, expanded = true) {
  return { id: item.id, version: item.version, kind: item.kind, index, expanded };
}

function matches(item: PendingRecoveryItem, saved: PendingRecoveryItem, t: Translate) {
  if (item.kind === "approval" || saved.kind === "approval") {
    return item.kind === "approval" && saved.kind === "approval" &&
      sameApprovalTarget(item, saved) && item.reason === saved.reason;
  }
  return item.id === saved.id && item.version === saved.version && item.sessionId === saved.sessionId &&
    item.kind === saved.kind && item.source === saved.source && presentItem(item, t).remove === presentItem(saved, t).remove;
}

export type RecoveryFocus = "entry" | "expand" | "send" | "discard" | "cancel" | "review" | "remove" | "reject";

export function useRecoveryActions({ t, recovery, historyBlocked, onClose, onRecoveryApplied }: {
  t: Translate;
  recovery: PendingRecoveryState;
  historyBlocked?: string;
  onClose(outcome?: Outcome): void;
  onRecoveryApplied?(): void;
}) {
  const { items, loading, unavailable, busyId, approval } = recovery;
  const [cursor, setCursor] = useState(() => items.length
    ? pick(items[0]!, 0) : { id: "", version: "", kind: "", index: 0, expanded: false });
  const [confirmation, setConfirmation] = useState<Confirmation>();
  const [working, setWorking] = useState<Action>();
  const [info, setInfo] = useState<Feedback>();
  const [error, setError] = useState<"failedInput" | "saveFailed" | ApprovalIssue>();
  const focus = useRef<RecoveryFocus | null>(null);
  const alive = useRef(true);
  const copySequence = useRef(0);
  const submitting = useRef(false);
  const completion = useRef<Outcome | undefined>(undefined);
  const cancelTicket = useRef<(() => void) | undefined>(undefined);
  const locked = !!working || busyId !== null;
  const blocked = locked || loading || unavailable;
  const index = items.findIndex((item) => item.kind === cursor.kind && item.id === cursor.id && item.version === cursor.version);
  const current = items[index];
  const remove = current && (current.kind === "approval" ? !canReviewApproval(current) : presentItem(current, t).remove);
  const confirm = current && confirmation && matches(current, confirmation.item, t) &&
    (!confirmation.preview || (!!approval && !unavailable && !historyBlocked && current.kind === "approval" && !remove));
  const preview = confirm ? confirmation?.preview : undefined;
  const invalid = !current || (!!confirmation && !confirm);

  function release() {
    const cancel = cancelTicket.current;
    cancelTicket.current = undefined;
    cancel?.();
  }

  useLayoutEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
      copySequence.current++;
      release();
    };
  }, []);

  useLayoutEffect(() => {
    // 清单可能先于命令回执移除当前项。等回执落定才选择下一项或关闭最后一个弹窗。
    if (locked || submitting.current) return;
    if (invalid) {
      release();
      const changed = cursor.kind === "approval" || items.some((item) => item.id === cursor.id);
      const issue = error !== "failedInput" && error !== "saveFailed" ? error : undefined;
      const outcome = completion.current ?? issue ?? (changed ? "updated" : "changed");
      completion.current = undefined;
      if (!items.length) { onClose(outcome); return; }
      const next = Math.min(cursor.index, items.length - 1);
      copySequence.current++;
      setCursor(pick(items[next]!, next));
      setConfirmation(undefined);
      setError(undefined);
      setInfo(outcome);
      focus.current = "entry";
    } else if (cursor.index !== index) setCursor({ ...cursor, index });
  });

  function clearNotices() {
    copySequence.current++;
    setInfo(undefined);
    setError(undefined);
  }

  function toggle(item: PendingRecoveryItem, at: number) {
    if (locked) return;
    clearNotices();
    const expand = index !== at || !cursor.expanded;
    focus.current = expand ? "expand" : null;
    setCursor(pick(item, at, expand));
  }

  function back() {
    if (locked || submitting.current) return;
    if (!confirm) { onClose(); return; }
    if (preview) { void decide("cancel"); return; }
    setConfirmation(undefined);
    focus.current = current.kind === "approval" ? remove ? "remove" : "reject" : "discard";
  }

  async function copy() {
    if (!current || current.kind === "approval" || !presentItem(current, t).copy || locked) return;
    const request = ++copySequence.current;
    let result: Feedback = "copied";
    try {
      await navigator.clipboard.writeText(current.text);
    } catch {
      result = "copyFailed";
    }
    if (alive.current && request === copySequence.current) setInfo(result);
  }

  function ask() {
    if (!current || blocked || submitting.current || confirmation) return;
    clearNotices();
    setConfirmation({ item: current });
    focus.current = "cancel";
  }

  function begin(action: Action) {
    submitting.current = true;
    clearNotices();
    setWorking(action);
  }

  function finish(target: RecoveryFocus) {
    submitting.current = false;
    if (!alive.current) return false;
    setWorking(undefined);
    setConfirmation(undefined);
    focus.current = target;
    return true;
  }

  async function submit(action: "send" | "discard") {
    if (!current || current.kind === "approval" || blocked || submitting.current || !alive.current) return;
    if (action === "send" ? confirm || !presentItem(current, t, historyBlocked).canSend : !confirm) return;
    begin(action);
    const result = await recovery.run(current, action);
    if (!finish(action) || !result) return;
    if (result.ok) {
      completion.current = result.action === "sent" ? "sent" : remove ? "removed" : "discarded";
      focus.current = "entry";
    } else if (result.reason === "stale") {
      setInfo("changed");
      focus.current = "entry";
    } else if (action === "discard" || result.reason === "unavailable") {
      setError("saveFailed");
    } else if (result.reason === "failed") {
      setError("failedInput");
    }
  }

  async function decide(action: ApprovalCommand["action"]) {
    if (!approval || current?.kind !== "approval" || locked || submitting.current || !alive.current) return;
    if (action !== "cancel" && (blocked || invalid)) return;
    if (action === "review") {
      if (confirm || remove || historyBlocked) return;
    } else if (action === "remove" || action === "reject") {
      if (!confirm || preview || remove !== (action === "remove")) return;
    } else if (!preview || !cancelTicket.current) return;
    begin(action);
    if (action === "cancel") cancelTicket.current = undefined;
    const result = preview ? await approval(current, action, preview.ticket) : await approval(current, action);
    const review = result?.ok && result.action === "review" ? result : undefined;
    if (!finish(action === "remove" || action === "reject" ? action : "review")) {
      if (review) void approval(current, "cancel", review.ticket);
      return;
    }
    if (preview) {
      if (!result) release();
      else cancelTicket.current = undefined;
    }
    if (!result) return;
    if (!result.ok) {
      const issue: ApprovalIssue = action === "approve" && result.reason === "failed"
        ? "approvalIssue.writeFailed" : `approvalIssue.${result.reason}`;
      setError((action === "remove" || action === "reject" || action === "deny") && result.reason === "failed" ? "saveFailed" : issue);
      return;
    }
    if (review) {
      if (action !== "review" || !validApprovalPreview(review)) {
        void approval(current, "cancel", review.ticket);
        setError("approvalIssue.preview");
        return;
      }
      cancelTicket.current = () => { void approval(current, "cancel", review.ticket); };
      setConfirmation({ item: current, preview: review });
      focus.current = "cancel";
      return;
    }
    if (action === "approve" && result.action === "applied") {
      completion.current = "applied";
      onRecoveryApplied?.();
    } else if (result.action === "denied") completion.current = "rejected";
    else if (result.action === "removed") completion.current = "removed";
  }

  return {
    locked, blocked, invalid, contentIndex: cursor.expanded ? index : -1, current, info, error, working, confirm,
    preview, remove, focus, submitting, toggle, back, copy, ask, submit, decide,
  };
}

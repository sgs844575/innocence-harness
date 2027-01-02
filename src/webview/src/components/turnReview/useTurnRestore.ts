import { useLayoutEffect, useRef, useState, type RefObject } from "react";
import type {
  TurnReviewCommand, TurnReviewCommandPort, TurnReviewFailure, TurnReviewFile, TurnReviewHunk, TurnReviewQuery,
  TurnReviewResult, TurnReviewView,
} from "../../../../shared/turnReviewIpc";
import {
  hasHunkActions, matchesApproval, pendingFile, reopenSelection, reviewSelection, toggleTarget, type ReviewTargets,
} from "./turnReviewSelection";

type Preview = Extract<TurnReviewResult, { state: "approval" }>;
type Dialog = Preview | Extract<TurnReviewResult, { state: "comparison" }>;
type Ticket = { value: string; send: TurnReviewCommandPort };
type Feedback = TurnReviewFailure | "applied" | "cancelled" | "decided" | "decisionDenied" | "decisionStale" | "decisionFailed";
type Reopened = { path: string; ref?: string; origin: Element | null };
export type ReviewEscape = RefObject<(() => boolean) | null>;

interface Options extends TurnReviewQuery {
  view?: TurnReviewView | null;
  command?: TurnReviewCommandPort;
  onApplied?: () => void;
  refreshing: boolean;
  reload: (preserve: boolean) => void;
  escape: ReviewEscape;
  focusChooser: (source?: "preview") => void;
}

async function send(port: TurnReviewCommandPort, input: TurnReviewCommand): Promise<TurnReviewResult> {
  try {
    const result = await port(input);
    if (!result) throw new Error();
    return result;
  } catch {
    // 批准后失去回执不能推断写入或回滚状态，异常原文也不得出现在界面。
    return { state: "error", reason: input.action === "answer" && input.approve ? "uncertain" : "unavailable" };
  }
}

function decisionError(result: TurnReviewResult): Feedback {
  if (result.state === "error" && result.reason === "denied") return "decisionDenied";
  if (result.state === "error" && result.reason === "stale") return "decisionStale";
  return "decisionFailed";
}

/** 本组件按会话、项目与轮次挂载。每张票据只能在产生它的视图上应答一次。 */
export function useTurnRestore({ sessionId, messageId, view, command, refreshing, reload, onApplied, escape, focusChooser }: Options) {
  const query = { sessionId, messageId };
  const [filter, setFilter] = useState("");
  const input = useRef<HTMLInputElement>(null);
  const actions = useRef<HTMLDivElement>(null);
  const [selected, setSelected] = useState<ReviewTargets>(() => new Set());
  const [reopened, setReopened] = useState<Reopened>();
  const reopenFocus = useRef<HTMLButtonElement>(null);
  const [feedback, setFeedback] = useState<Feedback>();
  const [dialog, setDialog] = useState<Dialog>();
  const [sending, setSending] = useState(false);
  const busy = sending || refreshing;
  const ticket = useRef<Ticket | null>(null);
  const cancelling = useRef<Ticket | null>(null);
  const trigger = useRef<HTMLButtonElement | null>(null);
  const locked = useRef(false);
  const active = useRef(true);
  const version = view?.version;
  const enabled = Boolean(command && version && view?.state === "recorded" && !view.inherited &&
    view.files.some((file) => pendingFile(file) || !!reopenSelection(file)) &&
    !view.issues.some((issue) => ["limit", "interrupted", "storage", "uncertain"].includes(issue)));
  const needle = filter.trim().toLowerCase();
  const visible = (file: TurnReviewFile) => file.path.toLowerCase().includes(needle);
  const hasHunks = view?.files.some(hasHunkActions);
  const { request, expected, hidden, conflict, kind, valid } = reviewSelection(view?.files ?? [], selected, visible);
  const blocked = !enabled || busy || hidden > 0 || !valid;

  function reject(held: Ticket) {
    void send(held.send, { ...query, action: "answer", ticket: held.value, approve: false });
  }
  useLayoutEffect(() => {
    active.current = true;
    return () => {
      active.current = false;
      const held = ticket.current;
      ticket.current = null;
      if (held) reject(held);
    };
  }, []);

  function clear() {
    if (!selected.size || locked.current || busy) return false;
    cancelling.current = null;
    // 操作栏内的按钮会随选择清空而消失或禁用。先把焦点交回长期存在的筛选框。
    if (actions.current?.contains(document.activeElement)) input.current?.focus();
    setSelected(new Set());
    setFeedback(undefined);
    return true;
  }
  useLayoutEffect(() => {
    escape.current = clear;
    return () => { escape.current = null; };
  });

  function toggle(file: TurnReviewFile, hunk?: TurnReviewHunk) {
    if (!enabled || locked.current || busy) return;
    cancelling.current = null;
    setFeedback(undefined);
    setSelected((previous) => toggleTarget(previous, file, hunk));
  }

  function begin() {
    cancelling.current = null;
    locked.current = true;
    // 临时禁用触发器前把焦点留在审查面板内，等待期间仍能用键盘切换轮次。
    focusChooser("preview");
    setSending(true);
    setFeedback(undefined);
  }

  function finish(result?: Feedback) {
    if (!active.current) return;
    locked.current = false;
    setSending(false);
    setDialog(undefined);
    setFeedback(result);
    if (!result || result === "cancelled") return;
    setSelected(new Set());
    if (result !== "decided") {
      setFilter("");
      focusChooser();
    }
    reload(result === "decided" || result === "applied");
    if (result === "applied") onApplied?.();
  }

  async function decide(file?: TurnReviewFile, hunk?: TurnReviewHunk) {
    if (!active.current || locked.current || busy || !enabled || !version || !command) return;
    const selection = file ? reopenSelection(file, hunk) : blocked ? undefined : request;
    if (!selection) return;
    begin();
    const origin = document.activeElement;
    const action = file ? "reopen" : "accept";
    const result = await send(command, { ...query, version, action, ...selection });
    if (result.state === "approval") reject({ value: result.ticket, send: command });
    if (!active.current) return;
    if (result.state !== (file ? "reopened" : "accepted")) {
      finish(decisionError(result));
      return;
    }
    if (file) setReopened({ path: file.path, ref: hunk?.ref, origin });
    finish("decided");
  }

  useLayoutEffect(() => {
    if (!reopened || busy) return;
    if (document.activeElement === reopened.origin) reopenFocus.current?.focus();
    setReopened(undefined);
  }, [reopened, busy]);

  async function preview(button: HTMLButtonElement, file?: TurnReviewFile) {
    if (!active.current || locked.current || busy || !enabled || !version || !command) return;
    if (file ? file.status !== "conflict" || !file.comparable || !file.id : blocked || conflict) return;
    begin();
    trigger.current = button;
    const result = await send(command, file
      ? { ...query, action: "compare", version, fileId: file.id! }
      : { ...query, action: "prepare", version, ...request });
    if (result.state === "approval") {
      const held = { value: result.ticket, send: command };
      if (!active.current || file || !matchesApproval(result, expected)) {
        reject(held);
        finish("stale");
        return;
      }
      ticket.current = held;
    } else if (result.state !== "comparison" || result.path !== file?.path) {
      finish(result.state === "error" ? result.reason : "unavailable");
      return;
    }
    if (!active.current) return;
    setDialog(result);
    setSending(false);
  }

  async function answer(approve: boolean) {
    const held = ticket.current;
    if (!active.current || !held) return;
    // 在异步应答前取走本地票据，同时阻止双击和卸载清理重复使用它。
    ticket.current = null;
    setSending(true);
    const response = await send(held.send, { ...query, action: "answer", ticket: held.value, approve });
    if (response.state === "error") finish(response.reason);
    else if (approve && response.state === "applied") finish("applied");
    else if (response.state === "cancelled") finish("cancelled");
    else finish(approve ? "uncertain" : "unavailable");
  }

  // 键盘退出时先撤销本地审批资格并归焦，不让下一次独立按键等候宿主回执。
  // 只有还未进入下一次选择或操作时，才展示这次拒绝的实际结果。
  function escapeDialog() {
    const held = ticket.current;
    if (busy || !dialog || (dialog.state === "approval" && !held)) return;
    ticket.current = null;
    finish();
    if (!held) return;
    cancelling.current = held;
    void send(held.send, { ...query, action: "answer", ticket: held.value, approve: false }).then((reply) => {
      if (!active.current || cancelling.current !== held) return;
      cancelling.current = null;
      setFeedback(reply.state === "cancelled" ? "cancelled" : reply.state === "error" ? reply.reason : "unavailable");
    });
  }

  return {
    enabled, selected, kind, hasHunks, busy, blocked, hidden, conflict, filter, setFilter, input, actions, visible,
    decide, reopened, reopenFocus,
    clearFilter() { setFilter(""); input.current?.focus(); },
    clear, toggle, dialog, feedback, preview, answer, escapeDialog,
    close() {
      if (dialog?.state === "comparison") finish();
      else void answer(false);
    },
    returnFocus() {
      if (!active.current) {
        // 历史更新会卸载旧弹窗，轮次选择器仍属于原会话。不要抢走新视图已安置的焦点。
        if (document.activeElement === document.body) focusChooser();
        return;
      }
      const origin = trigger.current;
      if (origin?.isConnected && !origin.disabled) origin.focus({ preventScroll: true });
      else focusChooser();
    },
  };
}

export type TurnRestore = ReturnType<typeof useTurnRestore>;

import { useLayoutEffect, useRef, useState, type RefObject } from "react";
import type {
  TurnReviewCommand, TurnReviewCommandPort, TurnReviewFailure, TurnReviewFile, TurnReviewQuery,
  TurnReviewResult, TurnReviewView,
} from "../../../../shared/turnReviewIpc";

type Preview = Extract<TurnReviewResult, { state: "approval" }>;
type Dialog = Preview | Extract<TurnReviewResult, { state: "comparison" }>;
type Ticket = { value: string; send: TurnReviewCommandPort };
type Feedback = TurnReviewFailure | "applied" | "cancelled";
export type ReviewEscape = RefObject<(() => boolean) | null>;

interface Options extends TurnReviewQuery {
  view?: TurnReviewView | null;
  command?: TurnReviewCommandPort;
  onApplied?: () => void;
  reload: () => void;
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

function matchesSelection(response: Preview, files: TurnReviewFile[]) {
  const expected = new Map(files.map((file) => [file.path, file.change]));
  return !!response.ticket && !!response.workspaceRoot && Array.isArray(response.files) && response.files.length === files.length &&
    response.files.every((file) => expected.get(file.path) === file.change && expected.delete(file.path));
}

/** 本组件按会话、项目与轮次挂载。每张票据只能在产生它的视图上应答一次。 */
export function useTurnRestore({ sessionId, messageId, view, command, reload, onApplied, escape, focusChooser }: Options) {
  const query = { sessionId, messageId };
  const [filter, setFilter] = useState("");
  const input = useRef<HTMLInputElement>(null);
  const actions = useRef<HTMLDivElement>(null);
  const [selected, setSelected] = useState<ReadonlySet<string>>(() => new Set());
  const [feedback, setFeedback] = useState<Feedback>();
  const [dialog, setDialog] = useState<Dialog>();
  const [busy, setBusy] = useState(false);
  const ticket = useRef<Ticket | null>(null);
  const trigger = useRef<HTMLButtonElement | null>(null);
  const locked = useRef(false);
  const active = useRef(true);
  const version = view?.version;
  const enabled = Boolean(command && version && view?.state === "recorded" && !view.inherited &&
    view.files.some((file) => file.id && (file.status === "pending" || file.status === "conflict")) &&
    !view.issues.some((issue) => ["limit", "interrupted", "storage", "uncertain"].includes(issue)));
  const needle = filter.trim().toLowerCase();
  const visible = (file: TurnReviewFile) => file.path.toLowerCase().includes(needle);
  const chosen = view?.files.filter((file) => file.id && selected.has(file.id)) ?? [];
  const hidden = chosen.filter((file) => !visible(file)).length;
  const conflict = chosen.some((file) => file.status === "conflict");
  const blocked = !enabled || busy || hidden > 0 || selected.size === 0 || selected.size !== chosen.length ||
    chosen.some((file) => file.status !== "pending");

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
    if (!selected.size || locked.current) return false;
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

  function toggle(file: TurnReviewFile) {
    const id = file.id;
    if (!enabled || !id || locked.current || (file.status !== "pending" && file.status !== "conflict")) return;
    setFeedback(undefined);
    setSelected((previous) => {
      const next = new Set(previous);
      if (!next.delete(id)) next.add(id);
      return next;
    });
  }

  function finish(result?: Feedback) {
    if (!active.current) return;
    locked.current = false;
    setBusy(false);
    setDialog(undefined);
    setFeedback(result);
    if (!result || result === "cancelled") return;
    setSelected(new Set());
    setFilter("");
    focusChooser();
    reload();
    if (result === "applied") onApplied?.();
  }

  async function preview(button: HTMLButtonElement, file?: TurnReviewFile) {
    if (!active.current || locked.current || !enabled || !version || !command) return;
    if (file ? file.status !== "conflict" || !file.comparable || !file.id : blocked) return;
    locked.current = true;
    trigger.current = button;
    // 临时禁用触发器前把焦点留在审查面板内，等待期间仍能用键盘切换轮次。
    focusChooser("preview");
    setBusy(true);
    setFeedback(undefined);
    const result = await send(command, file
      ? { ...query, action: "compare", version, fileId: file.id! }
      : { ...query, action: "prepare", version, fileIds: chosen.map((item) => item.id!) });
    if (result.state === "approval") {
      const held = { value: result.ticket, send: command };
      if (!active.current || file || !matchesSelection(result, chosen)) {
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
    setBusy(false);
  }

  async function answer(approve: boolean) {
    const held = ticket.current;
    if (!active.current || !held) return;
    // 在异步应答前取走本地票据，同时阻止双击和卸载清理重复使用它。
    ticket.current = null;
    setBusy(true);
    const response = await send(held.send, { ...query, action: "answer", ticket: held.value, approve });
    if (response.state === "error") finish(response.reason);
    else if (approve && response.state === "applied") finish("applied");
    else if (response.state === "cancelled") finish("cancelled");
    else finish(approve ? "uncertain" : "unavailable");
  }

  return {
    enabled, selected, busy, blocked, hidden, conflict, filter, setFilter, input, actions, visible,
    clearFilter() { setFilter(""); input.current?.focus(); },
    clear, toggle, dialog, feedback, preview, answer,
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

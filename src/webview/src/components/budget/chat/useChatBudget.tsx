import { useCallback, useLayoutEffect, useRef, useState, type RefCallback, type RefObject } from "react";
import { Bell, CircleAlert, CircleStop, TriangleAlert, Wallet, X } from "lucide-react";
import type { BudgetTranslate } from "../contracts";
import { BudgetDialog } from "../dialog/BudgetDialog";
import { useBudget } from "../state/BudgetProvider";
import { sessionBudgetView, type SessionBudgetNotice } from "./sessionBudgetView";
import "./chatBudget.css";

const icon = { size: 15, strokeWidth: 1.5, "aria-hidden": true } as const;

function ChatBudgetNotice({ t, notice, open, manage, dismiss, noticeRef }: {
  t: BudgetTranslate;
  notice: SessionBudgetNotice;
  open: () => void;
  manage?: () => void;
  dismiss: () => void;
  noticeRef: RefCallback<HTMLDivElement>;
}) {
  const Icon = notice.event === "warning" ? Bell : notice.event === "limit" ? CircleStop : CircleAlert;
  const edit = notice.manage && manage;
  return (
    <div ref={noticeRef} className="chat-budget-notice" data-event={notice.event} data-budget-action="" data-testid="budget-notice">
      <Icon {...icon} size={16} />
      <div className="min-w-0" role={notice.event === "blocked" ? "alert" : "status"}>
        <strong>{notice.title}</strong>
        <div>{notice.detail}</div>
      </div>
      <button type="button" className="chat-budget-action" onClick={edit || open}>
        {t(edit ? "cost.manageModels" : "budget.chat.view")}
      </button>
      <button type="button" className="chat-budget-action" aria-label={t("budget.chat.close")} onClick={dismiss}>
        <X {...icon} />
      </button>
    </div>
  );
}

/** 两个入口共享同一份会话预算。读数刷新不改变输入内容、光标或弹层中的编辑稿。 */
export function useChatBudget(
  t: BudgetTranslate, sessionId: string | undefined, title: string | undefined, input: RefObject<HTMLTextAreaElement | null>,
  onManageModels?: () => void,
) {
  const [editing, setEditing] = useState<string>();
  const trigger = useRef<HTMLButtonElement>(null);
  const opener = useRef<{ id: string; element: Element | null } | null>(null);
  const binding = useBudget(sessionId ? { kind: "session", id: sessionId } : undefined);
  const lost = useRef<string | undefined>(undefined);
  const noticeRef = useCallback((node: HTMLDivElement | null) => {
    if (!node) return;
    // 外部通知可能直接撤下提示条。在节点卸载前只记录仍聚焦于此的会话。
    return () => { if (node.contains(document.activeElement)) lost.current = sessionId; };
  }, [sessionId]);
  useLayoutEffect(() => {
    const previous = lost.current;
    lost.current = undefined;
    if (previous && previous === sessionId && !editing && document.activeElement === document.body) {
      input.current?.focus({ preventScroll: true });
    }
  });
  useLayoutEffect(() => {
    if (editing && editing !== sessionId) setEditing(undefined);
    if (editing) return;
    // 读取新版本后提示条可能已经撤下。此时仅在同一会话仍可见时接回焦点。
    const from = opener.current;
    opener.current = null;
    if (from && from.id === sessionId && !from.element?.isConnected && document.activeElement === document.body)
      trigger.current?.focus({ preventScroll: true });
  }, [editing, sessionId]);
  if (!sessionId || binding.phase === "unavailable") return;
  const view = sessionBudgetView(sessionId, binding.phase === "failed" ? undefined : binding.budget, binding.notice, t);
  const open = () => {
    opener.current = { id: sessionId, element: document.activeElement };
    setEditing(sessionId);
  };
  const close = () => setEditing(undefined);
  return {
    open,
    status: (
      <button type="button" ref={trigger} className="chat-budget-action chat-budget-status"
        data-budget-action="" data-testid="budget-status" data-state={view.status || undefined} aria-haspopup="dialog"
        aria-label={view.label} title={view.label} onClick={open}>
        <Wallet {...icon} size={14} />
        {t("budget.chat.short")}
        {view.status === "limit" || view.status === "unknown"
          ? <TriangleAlert {...icon} size={13} />
          : view.amount !== undefined && <span className="truncate font-mono tabular-nums">{view.amount}</span>}
      </button>
    ),
    notice: view.notice && (
      <ChatBudgetNotice t={t} notice={view.notice} open={open} manage={onManageModels} noticeRef={noticeRef}
        dismiss={() => { binding.dismiss(); trigger.current?.focus({ preventScroll: true }); }} />
    ),
    dialog: editing === sessionId && (
      <BudgetDialog key={sessionId} t={t}
        subject={{ target: { kind: "session", id: sessionId }, name: title || sessionId }}
        onClose={close} onManageModels={onManageModels && (() => { close(); onManageModels(); })} />
    ),
  };
}

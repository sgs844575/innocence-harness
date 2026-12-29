import { ChevronRight, CircleCheck, History, Info, TriangleAlert } from "lucide-react";
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";
import type { HarnessSettings } from "../../../../shared/ipc";
import { usePendingRecovery } from "../../state/usePendingRecovery";
import { PendingRecoveryDialog } from "./PendingRecoveryDialog";
import { useActivationPointer, useHeldActivation } from "../ui/useActivationGuard";
import { attachmentModelKey, type Outcome, type Translate } from "./pendingRecoveryModel";
import "./pendingRecovery.css";

interface Props {
  t: Translate;
  sessionId: string;
  streaming: boolean;
  settings: HarnessSettings | null;
  input: RefObject<HTMLTextAreaElement | null>;
  historyBlocked?: string;
  onRecoveryApplied?: () => void;
}

/** 入口和弹窗按原会话挂载，普通输入、继续和实时审批仍由各自的控件处理。 */
export function PendingRecovery({ sessionId, streaming, settings, t, input, historyBlocked, onRecoveryApplied }: Props) {
  const recovery = usePendingRecovery(sessionId, streaming, attachmentModelKey(settings));
  const holdActivation = useHeldActivation(input);
  const guardClick = useActivationPointer();
  const items = recovery.items.filter((row) => row.sessionId === sessionId);
  const [open, setOpen] = useState(false);
  const [notice, setNotice] = useState<Outcome>();
  const trigger = useRef<HTMLButtonElement>(null);
  const hadFocus = useRef(false);
  const bindTrigger = useCallback((node: HTMLButtonElement | null) => {
    // 在入口被外部更新移除前记录实际焦点，不能干扰时间线或输入卡外的其他控件。
    hadFocus.current = !node && document.activeElement === trigger.current;
    trigger.current = node;
  }, []);
  const mounted = useRef(true);
  const retrying = useRef(false);
  const failed = recovery.unavailable && !open;
  const Icon = failed ? TriangleAlert : History;
  const FeedbackIcon = notice === "changed" || notice === "updated" || notice?.startsWith("approvalIssue.") ? Info : CircleCheck;

  useLayoutEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  useLayoutEffect(() => {
    if (!open && !trigger.current && hadFocus.current) {
      hadFocus.current = false;
      if (document.activeElement === document.body) input.current?.focus({ preventScroll: true });
    }
    if (!retrying.current || recovery.loading) return;
    retrying.current = false;
    if (failed || (document.activeElement !== trigger.current && document.activeElement !== document.body)) return;
    if (items.length) setOpen(true);
    else input.current?.focus({ preventScroll: true });
  }, [failed, recovery.loading, items.length, input, open]);

  useEffect(() => {
    if (!notice) return;
    const timer = window.setTimeout(() => setNotice(undefined), 2400);
    return () => window.clearTimeout(timer);
  }, [notice]);

  function show() {
    if (open || recovery.busyId !== null || (failed && recovery.loading)) return;
    setNotice(undefined);
    if (failed) {
      retrying.current = true;
      trigger.current?.focus({ preventScroll: true });
    } else if (items.length) setOpen(true);
    // 重开时附件可能已恢复，或原来占用的路由已空闲。
    if (!recovery.loading) recovery.refresh();
  }

  function restoreFocus() {
    if (!mounted.current || document.activeElement !== document.body) return;
    (trigger.current ?? input.current)?.focus({ preventScroll: true });
  }

  return <>
    {(items.length > 0 || failed) && (
      <button
        type="button" ref={bindTrigger} className="pending-reminder" onClickCapture={guardClick} onClick={show} onKeyDown={holdActivation}
        data-testid={failed ? "pending-recovery-retry" : "pending-recovery-reminder"}
        aria-haspopup={failed ? undefined : "dialog"} aria-disabled={failed && recovery.loading}
      >
        <Icon size={18} strokeWidth={1.5} aria-hidden />
        <span className="pending-summary">
          <strong>{failed ? t("pendingRecovery.storageHint") : t("pendingRecovery.prompt").replace("{n}", String(items.length))}</strong>
          {!failed && <span>{t("pendingRecovery.quiet")}</span>}
        </span>
        <span className="inline-flex shrink-0 items-center gap-1 font-medium">
          {t(failed ? "pendingRecovery.retry" : "pendingRecovery.view")}
          <ChevronRight size={14} strokeWidth={1.5} aria-hidden />
        </span>
      </button>
    )}
    {open && <PendingRecoveryDialog
      t={t} recovery={{ ...recovery, items }} historyBlocked={historyBlocked} returnFocus={restoreFocus}
      onActivation={holdActivation}
      onSurfaceClick={guardClick}
      onRecoveryApplied={onRecoveryApplied}
      onClose={(outcome) => { setOpen(false); setNotice(outcome); }}
    />}
    {notice && !items.length && !failed && <div role="status" data-testid="pending-recovery-feedback"
      className="mb-3 flex min-h-12 items-center gap-3 rounded-(--radius-pop) border border-(--color-border) bg-(--color-panel) px-3 py-2 text-(length:--font-size-small) text-(--color-foreground)">
      <FeedbackIcon aria-hidden size={18} strokeWidth={1.5} className="shrink-0" />
      <span className="min-w-0 wrap-anywhere">{t("pendingRecovery." + notice)}</span>
    </div>}
  </>;
}

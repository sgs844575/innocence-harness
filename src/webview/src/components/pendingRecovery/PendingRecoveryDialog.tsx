import * as Dialog from "@radix-ui/react-dialog";
import { CircleCheck, History, ShieldCheck, ShieldX, Trash2, TriangleAlert, X } from "lucide-react";
import { useLayoutEffect, useRef, type KeyboardEvent, type MouseEvent } from "react";
import type { PendingRecoveryState } from "../../state/usePendingRecovery";
import { DiscardConfirmation, PendingRecord } from "./PendingRecord";
import { ApprovalConfirmation, PendingApproval } from "./PendingApproval";
import { useRecoveryActions, type RecoveryFocus } from "./useRecoveryActions";
import type { Feedback, Outcome, Translate } from "./pendingRecoveryModel";

interface Props {
  t: Translate;
  recovery: PendingRecoveryState;
  historyBlocked?: string;
  onActivation?(event: KeyboardEvent<HTMLElement>): void;
  onSurfaceClick?(event: MouseEvent<HTMLElement>): void;
  onClose(outcome?: Outcome): void;
  returnFocus(): void;
  onRecoveryApplied?(): void;
}

/** 即时完成可能让下一条的按钮出现在同一位置。连击的后续点击不是新的确认。 */
function guardRepeat(event: MouseEvent) {
  if (event.detail > 1 && event.target instanceof Element && event.target.closest(".pending-actions button, .pending-dialog footer button")) {
    event.preventDefault();
    event.stopPropagation();
  }
}

function MessageFeedback({ t, info }: { t: Translate; info: Feedback }) {
  const warning = info === "changed" || info === "updated" || info === "copyFailed" || info.startsWith("approvalIssue.");
  const Icon = warning ? TriangleAlert : CircleCheck;
  return <div className="pending-feedback" data-testid="pending-recovery-feedback" role="status" data-warning={warning}>
    <Icon size={15} strokeWidth={1.5} aria-hidden /><span>{t("pendingRecovery." + info)}</span>
  </div>;
}

export function PendingRecoveryDialog(props: Props) {
  const { t, recovery, historyBlocked, onActivation, onSurfaceClick, returnFocus } = props;
  const { items, loading, unavailable } = recovery;
  const {
    locked, blocked, invalid, contentIndex, current, info, error, working, confirm, preview, remove,
    focus, submitting, toggle, back, copy, ask, submit, decide,
  } = useRecoveryActions(props);
  const content = useRef<HTMLDivElement>(null);
  const retryFocus = useRef<{ anchor: Element | null; target: RecoveryFocus } | null>(null);
  const rejecting = confirm && current?.kind === "approval" && !preview && !remove;
  const title = preview ? "approveQ" : rejecting ? "rejectQ" : confirm ? remove ? "removeQ" : "dropQ" : "title";
  const Icon = preview ? ShieldCheck : rejecting ? ShieldX : confirm ? Trash2 : History;
  const inputError = error === "failedInput" || error === "saveFailed" ? error : undefined;
  const approvalError = error === "failedInput" ? undefined : error;

  function aim(target: RecoveryFocus) {
    const dialog = content.current;
    if (!dialog) return;
    const element = target !== "entry" && target !== "expand" &&
      dialog.querySelector<HTMLButtonElement>(".pending-" + target + ":enabled");
    const button = element || dialog.querySelector<HTMLButtonElement>(".pending-entry[aria-expanded=true]:enabled, .pending-cancel:enabled")
      || dialog.querySelector<HTMLButtonElement>(".pending-entry:enabled, .pending-close:enabled");
    (button ?? dialog).focus({ preventScroll: true });
    button?.scrollIntoView?.({ block: target === "expand" ? "start" : "nearest", inline: "nearest" });
  }

  useLayoutEffect(() => {
    // 清单可能先于命令回执移除当前项。等回执落定才选择下一项或关闭最后一个弹窗。
    if (locked || submitting.current) {
      content.current?.focus({ preventScroll: true });
      return;
    }
    if (invalid) {
      retryFocus.current = null;
      return;
    }
    if (focus.current) {
      const target = focus.current;
      focus.current = null;
      retryFocus.current = null;
      if (loading && target !== "entry" && target !== "expand" && target !== "cancel") {
        aim("entry");
        retryFocus.current = { anchor: document.activeElement, target };
      } else aim(target);
    } else if (retryFocus.current && !loading) {
      const { anchor, target } = retryFocus.current;
      retryFocus.current = null;
      if (!unavailable && document.activeElement === anchor) aim(target);
    } else if (document.activeElement === document.body || document.activeElement?.matches(":disabled")) {
      aim("entry");
    }
  });

  return (
    <Dialog.Root open onOpenChange={(open) => { if (!open) back(); }}>
      <Dialog.Portal>
        <Dialog.Overlay
          className="fixed inset-0 z-50 bg-(--color-markdown-table-backdrop)" data-testid="pending-recovery-overlay"
          onPointerDown={(event) => { if (confirm || locked) event.preventDefault(); }}
          onMouseDown={(event) => event.preventDefault()}
          onClickCapture={onSurfaceClick}
          onClick={(event) => {
            if (event.target === event.currentTarget && event.button === 0 && !confirm && !locked) back();
          }}
        />
        <Dialog.Content
          ref={content} aria-modal="true" aria-busy={locked} data-testid="pending-recovery-dialog"
          data-compact={!!confirm} className="pending-dialog fixed top-1/2 left-1/2 z-50 -translate-x-1/2 -translate-y-1/2"
          onOpenAutoFocus={(event) => { event.preventDefault(); aim("entry"); }}
          onCloseAutoFocus={(event) => { event.preventDefault(); returnFocus(); }}
          // 等蒙版收到完整的第一次点击再关闭，避免指针按下后露出后方审批按钮。
          onInteractOutside={(event) => event.preventDefault()}
          onEscapeKeyDown={(event) => {
            if (locked || event.isComposing || event.keyCode === 229) event.preventDefault();
            else if (confirm) { event.preventDefault(); back(); }
          }}
          onMouseDownCapture={guardRepeat} onClickCapture={(event) => {
            guardRepeat(event);
            if (!event.defaultPrevented) onSurfaceClick?.(event);
          }}
          onKeyDown={(event) => {
            if (locked && event.key === "Tab") event.preventDefault();
            onActivation?.(event);
          }}
        >
          <header>
            <Icon size={19} strokeWidth={1.5} aria-hidden />
            <Dialog.Title>{t("pendingRecovery." + title)}{!confirm && <span> · {items.length}</span>}</Dialog.Title>
            <button type="button" className="pending-close" data-testid="pending-recovery-close" onClick={back}
              title={t("pendingRecovery.close")} aria-label={t("pendingRecovery.close")} disabled={locked}>
              <X size={16} strokeWidth={1.5} aria-hidden />
            </button>
          </header>
          {confirm && current ? current.kind === "approval" ? (
            <ApprovalConfirmation item={current} t={t} locked={locked} blocked={blocked || !recovery.approval}
              onCancel={back} onAction={decide} working={working} changes={preview?.changes} />
          ) : (
            <DiscardConfirmation item={current} t={t} locked={locked} blocked={blocked}
              onCancel={back} onConfirm={() => void submit("discard")} working={working} />
          ) : <>
            <Dialog.Description className="pending-context pending-note">{t("pendingRecovery.context")}</Dialog.Description>
            <ol className="pending-list scrollbar-thin" data-testid="pending-recovery-list">
              {items.map((item, at) => {
                const key = JSON.stringify([item.kind, item.id, item.version]);
                const row = {
                  t, open: contentIndex === at, locked, working, historyBlocked,
                  onToggle: () => { retryFocus.current = null; toggle(item, at); },
                };
                return item.kind === "approval" ? (
                  <PendingApproval key={key} item={item} {...row} blocked={blocked || !recovery.approval}
                    onConfirm={ask} onAction={decide} error={approvalError} />
                ) : (
                  <PendingRecord key={key} item={item} {...row} blocked={blocked} error={inputError}
                    onSend={() => void submit("send")} onCopy={() => void copy()} onDiscard={ask} />
                );
              })}
            </ol>
            {info && <MessageFeedback t={t} info={info} />}
          </>}
          {unavailable && <div className="pending-feedback" data-warning="true">
            <TriangleAlert size={15} strokeWidth={1.5} aria-hidden />
            <span role="alert">{t("pendingRecovery.storageHint")}</span>
            <button type="button" data-testid="pending-recovery-retry" disabled={locked || loading}
              className="pending-cancel" onClick={recovery.refresh}>{t("pendingRecovery.retry")}</button>
          </div>}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

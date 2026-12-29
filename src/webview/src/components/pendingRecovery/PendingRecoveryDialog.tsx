import * as Dialog from "@radix-ui/react-dialog";
import { CircleCheck, History, Trash2, TriangleAlert, X } from "lucide-react";
import { useLayoutEffect, useRef, useState, type KeyboardEvent, type MouseEvent } from "react";
import type { PendingInputView } from "../../../../shared/pendingRecoveryIpc";
import type { PendingRecoveryState } from "../../state/usePendingRecovery";
import { DiscardConfirmation, PendingRecord } from "./PendingRecord";
import { presentItem, type Action, type Feedback, type Outcome, type Translate } from "./pendingRecoveryModel";

interface Props {
  t: Translate;
  recovery: PendingRecoveryState;
  historyBlocked?: string;
  onActivation?(event: KeyboardEvent<HTMLElement>): void;
  onSurfaceClick?(event: MouseEvent<HTMLElement>): void;
  onClose(outcome?: Outcome): void;
  returnFocus(): void;
}

type Focus = "entry" | "expand" | "send" | "discard" | "cancel";
function pick(item: PendingInputView, index: number, expanded = true) {
  return { id: item.id, version: item.version, index, expanded };
}

/** 即时完成可能让下一条的按钮出现在同一位置。连击的后续点击不是新的确认。 */
function guardRepeat(event: MouseEvent) {
  if (event.detail > 1 && event.target instanceof Element && event.target.closest(".pending-actions button, .pending-confirm")) {
    event.preventDefault();
    event.stopPropagation();
  }
}

function MessageFeedback({ t, info }: { t: Translate; info: Feedback }) {
  const warning = info === "changed" || info === "updated" || info === "copyFailed";
  const Icon = warning ? TriangleAlert : CircleCheck;
  return <div className="pending-feedback" data-testid="pending-recovery-feedback" role="status" data-warning={warning}>
    <Icon size={15} strokeWidth={1.5} aria-hidden /><span>{t("pendingRecovery." + info)}</span>
  </div>;
}

export function PendingRecoveryDialog({ t, recovery, historyBlocked, onActivation, onSurfaceClick, onClose, returnFocus }: Props) {
  const { items, loading, unavailable, busyId } = recovery;
  const [cursor, setCursor] = useState(() => items.length
    ? pick(items[0]!, 0) : { id: "", version: "", index: 0, expanded: false });
  const [confirmation, setConfirmation] = useState<PendingInputView>();
  const [working, setWorking] = useState<Action>();
  const [info, setInfo] = useState<Feedback>();
  const [error, setError] = useState<"failedInput" | "saveFailed">();
  const content = useRef<HTMLDivElement>(null);
  const focus = useRef<Focus | null>(null);
  const retryFocus = useRef<{ anchor: Element | null; target: Action } | null>(null);
  const alive = useRef(true);
  const copySequence = useRef(0);
  const submitting = useRef(false);
  const completion = useRef<Outcome | undefined>(undefined);
  const locked = !!working || busyId !== null;
  const blocked = locked || loading || unavailable;
  const index = items.findIndex((item) => item.id === cursor.id && item.version === cursor.version);
  const current = items[index];
  const remove = current && presentItem(current, t).remove;
  const confirm = current && confirmation && current.id === confirmation.id && current.version === confirmation.version &&
    current.source === confirmation.source && remove === presentItem(confirmation, t).remove;
  const title = confirm ? remove ? "removeQ" : "dropQ" : "title";
  const Icon = confirm ? Trash2 : History;

  useLayoutEffect(() => {
    alive.current = true;
    return () => { alive.current = false; copySequence.current++; };
  }, []);

  function aim(target: Focus) {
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
    if (!current || (confirmation && !confirm)) {
      const outcome = completion.current ?? (items.some((item) => item.id === cursor.id) ? "updated" : "changed");
      completion.current = undefined;
      retryFocus.current = null;
      if (!items.length) { onClose(outcome); return; }
      const next = Math.min(cursor.index, items.length - 1);
      copySequence.current++;
      setCursor(pick(items[next]!, next));
      setConfirmation(undefined);
      setError(undefined);
      setInfo(outcome);
      focus.current = "entry";
      return;
    }
    if (cursor.index !== index) setCursor({ ...cursor, index });
    if (focus.current) {
      const target = focus.current;
      focus.current = null;
      if (loading && (target === "send" || target === "discard")) {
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

  function toggle(item: PendingInputView, at: number) {
    if (locked) return;
    copySequence.current++;
    retryFocus.current = null;
    setInfo(undefined);
    setError(undefined);
    const expand = index !== at || !cursor.expanded;
    if (expand) focus.current = "expand";
    setCursor(pick(item, at, expand));
  }

  function back() {
    if (locked || submitting.current) return;
    if (!confirm) { onClose(); return; }
    setConfirmation(undefined);
    focus.current = "discard";
  }

  async function copy() {
    if (!current || !presentItem(current, t).copy || locked) return;
    const request = ++copySequence.current;
    let result: Feedback = "copied";
    try {
      await navigator.clipboard.writeText(current.text);
    } catch {
      result = "copyFailed";
    }
    if (alive.current && request === copySequence.current) setInfo(result);
  }

  function askDiscard() {
    if (!current || blocked) return;
    copySequence.current++;
    setInfo(undefined);
    setError(undefined);
    setConfirmation(current);
    focus.current = "cancel";
  }

  async function submit(action: Action) {
    if (!current || blocked || submitting.current || !alive.current) return;
    if (action === "send" ? confirm || !presentItem(current, t, historyBlocked).canSend : !confirm) return;
    submitting.current = true;
    copySequence.current++;
    setWorking(action);
    setError(undefined);
    setInfo(undefined);
    const result = await recovery.run(current, action);
    submitting.current = false;
    if (!alive.current) return;
    setWorking(undefined);
    setConfirmation(undefined);
    focus.current = action;
    if (!result) return;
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
          {confirm && current ? (
            <DiscardConfirmation item={current} t={t} locked={locked} blocked={blocked}
              onCancel={back} onConfirm={() => void submit("discard")} working={working} />
          ) : <>
            <Dialog.Description className="pending-context pending-note">{t("pendingRecovery.context")}</Dialog.Description>
            <ol className="pending-list scrollbar-thin" data-testid="pending-recovery-list">
              {items.map((item, at) => (
                <PendingRecord key={JSON.stringify([item.id, item.version])} item={item} t={t}
                  open={index === at && cursor.expanded} onToggle={() => toggle(item, at)} historyBlocked={historyBlocked}
                  onSend={() => void submit("send")} onCopy={() => void copy()} onDiscard={askDiscard}
                  locked={locked} blocked={blocked} working={working} error={error} />
              ))}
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

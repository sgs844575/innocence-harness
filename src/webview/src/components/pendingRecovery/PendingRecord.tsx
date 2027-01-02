import * as Dialog from "@radix-ui/react-dialog";
import {
  ChevronDown, ChevronUp, Copy, CornerDownRight, FileText, FileWarning, FolderOpen, Info, ListOrdered,
  LoaderCircle, Paperclip, SendHorizontal, Shield, Trash2, TriangleAlert,
} from "lucide-react";
import { useId, type KeyboardEvent, type ReactNode } from "react";
import type { PendingInputView } from "../../../../shared/pendingRecoveryIpc";
import type { PendingRecoveryItem } from "../../state/usePendingRecovery";
import { attachmentSize, presentItem, receivedAt, type Action, type Translate } from "./pendingRecoveryModel";
import { useScrollRegion } from "./useScrollRegion";
import { pageNames } from "../../lib/scannedPdf";

interface ItemProps {
  t: Translate;
  item: PendingInputView;
  locked: boolean;
  blocked: boolean;
  working?: Action;
  historyBlocked?: string;
}

function MessageText({ text, locked }: { text: string; locked: boolean }) {
  const scroll = useScrollRegion<HTMLParagraphElement>(locked, text);
  return <p {...scroll} className="pending-message scrollbar-thin select-text">{text}</p>;
}

function Message({ item, t, locked }: Pick<ItemProps, "item" | "t" | "locked">) {
  const Icon = item.reason === "missing" ? FileWarning : FileText;
  return <>
    {item.text.trim() && <MessageText text={item.text} locked={locked} />}
    {!!item.attachments.length && (
      <ul aria-label={t("pendingRecovery.attachment")} className="flex min-w-0 flex-wrap gap-2">
        {item.attachments.map(({ name, byteLength, pages }, index) => (
          <li className="pending-attachment" key={index}>
            <Icon size={15} strokeWidth={1.5} aria-hidden />
            <div className="min-w-0 flex-1 select-text">
              <code dir="ltr">{name}</code>
              {!!pages?.length && <span className="pending-meta block wrap-anywhere">{pageNames(pages, t)}</span>}
            </div>
            <span className="pending-meta shrink-0">{attachmentSize(byteLength, t)}</span>
          </li>
        ))}
      </ul>
    )}
  </>;
}

export function Loading() {
  return <LoaderCircle className="pending-spinner" size={15} strokeWidth={1.5} aria-hidden />;
}

function move(event: KeyboardEvent<HTMLButtonElement>) {
  if (event.altKey || event.ctrlKey || event.metaKey || event.nativeEvent.isComposing) return;
  const buttons = event.currentTarget.closest("ol")?.querySelectorAll<HTMLButtonElement>("button[aria-expanded]");
  if (!buttons?.length) return;
  const index = Array.from(buttons).indexOf(event.currentTarget);
  let next: number;
  switch (event.key) {
    case "Home": next = 0; break;
    case "End": next = buttons.length - 1; break;
    case "ArrowLeft":
    case "ArrowUp": next = (index + buttons.length - 1) % buttons.length; break;
    case "ArrowRight":
    case "ArrowDown": next = (index + 1) % buttons.length; break;
    default: return;
  }
  event.preventDefault();
  buttons[next]?.focus();
}

export function RecoveryRow({
  t, item, locked, open, onToggle, summary: { source, tag, workspace, preview, warning }, children,
}: {
  item: PendingRecoveryItem;
  t: Translate;
  locked: boolean;
  open: boolean;
  onToggle(): void;
  summary: Pick<ReturnType<typeof presentItem>, "source" | "tag" | "workspace" | "preview" | "warning">;
  children: ReactNode;
}) {
  const id = useId();
  const { day, time, iso } = receivedAt(item.createdAt, t);
  const Icon = item.kind === "approval" ? Shield : item.kind === "steer" ? CornerDownRight : ListOrdered;
  const Chevron = open ? ChevronUp : ChevronDown;
  const attached = item.kind !== "approval" && item.attachments.length > 0;
  return (
    <li data-expanded={open}>
      <button
        type="button" id={id} className="pending-entry" data-testid="pending-recovery-entry" data-kind={item.kind}
        onClick={onToggle} onKeyDown={move} aria-expanded={open} disabled={locked}
        aria-controls={open ? id + "-detail" : undefined}
      >
        <span className="pending-kind-icon"><Icon size={18} strokeWidth={1.5} aria-hidden /></span>
        <span className="flex min-w-0 flex-1 flex-col gap-1">
          <span className="pending-identity">
            <span className="font-(--font-weight-emphasis)">{t("pendingRecovery." + item.kind)}</span>
            <span className="pending-tag" data-warning={warning}>{t("pendingRecovery." + tag)}</span>
            {attached && <Paperclip size={13} strokeWidth={1.5} aria-label={t("pendingRecovery.attachment")} />}
            <time className="pending-meta ml-auto whitespace-nowrap tabular-nums" dateTime={iso}>{time}</time>
          </span>
          {!open && <span className="pending-note truncate" title={preview}>{preview}</span>}
        </span>
        <Chevron className="mt-1" size={15} strokeWidth={1.5} aria-hidden />
      </button>
      {open && (
        <div className="pending-detail" id={id + "-detail"} data-testid="pending-recovery-detail" role="region" aria-labelledby={id}>
          <div className="pending-meta flex min-w-0 flex-wrap items-center gap-2">{source}<span>·</span>{day}</div>
          <div className="pending-note flex min-w-0 flex-wrap items-start gap-x-3 gap-y-1">
            <FolderOpen className="mt-0.5" size={15} strokeWidth={1.5} aria-label={t("pendingRecovery.folder")} />
            <code className="min-w-0 select-text" dir="ltr">{workspace}</code>
          </div>
          {children}
        </div>
      )}
    </li>
  );
}

export function PendingRecord({
  t, item, locked, blocked, working, historyBlocked, open, onToggle, onCopy, onDiscard, onSend, error,
}: ItemProps & {
  open: boolean;
  onToggle(): void;
  onCopy(): void;
  onDiscard(): void;
  onSend(): void;
  error?: "failedInput" | "saveFailed";
}) {
  const summary = presentItem(item, t, historyBlocked);
  const { notice, copy, remove, canSend } = summary;
  const followUp = item.kind === "steer";
  const sending = working === "send";
  const attached = item.attachments.length > 0;
  const hint = followUp ? "steerHint" : attached ? "verifyAttachment" : "againInput";
  const label = sending ? attached ? "checkingFile" : "sending" : "send";
  return (
    <RecoveryRow item={item} t={t} locked={locked} open={open} onToggle={onToggle} summary={summary}>
      <Message item={item} t={t} locked={locked} />
      {notice && <div role="note" className="pending-note-box" data-tone="warning">
        <Info size={15} strokeWidth={1.5} aria-hidden /><p>{notice}</p>
      </div>}
      {error && <div role="alert" className="pending-note-box" data-tone="danger">
        <TriangleAlert size={15} strokeWidth={1.5} aria-hidden /><p>{t("pendingRecovery." + error)}</p>
      </div>}
      {!notice && !error && (followUp
        ? <div role="note" className="pending-note-box"><Info size={15} strokeWidth={1.5} aria-hidden /><p>{t("pendingRecovery." + hint)}</p></div>
        : <p className="pending-note">{t("pendingRecovery." + hint)}</p>)}
      <div className="pending-actions">
        {copy && <button type="button" data-testid="pending-recovery-copy" onClick={onCopy} disabled={locked}>
          <Copy size={15} strokeWidth={1.5} aria-hidden />{t("pendingRecovery.copy")}
        </button>}
        <button type="button" data-testid="pending-recovery-discard" className="pending-discard" onClick={onDiscard} disabled={blocked}>
          <Trash2 size={15} strokeWidth={1.5} aria-hidden />{t(remove ? "pendingRecovery.remove" : "pendingRecovery.discard")}
        </button>
        {canSend && (
          <button type="button" data-testid="pending-recovery-send" className="pending-send ml-auto"
            onClick={onSend} disabled={blocked} aria-busy={sending}>
            {sending ? <Loading /> : <SendHorizontal size={15} strokeWidth={1.5} aria-hidden />}
            {t("pendingRecovery." + label)}
          </button>
        )}
      </div>
    </RecoveryRow>
  );
}

export function DiscardConfirmation({ t, item, locked, blocked, working, onCancel, onConfirm }: ItemProps & {
  onCancel(): void;
  onConfirm(): void;
}) {
  const { source, workspace, remove } = presentItem(item, t);
  const scroll = useScrollRegion<HTMLDivElement>(locked, t);
  const { day, time } = receivedAt(item.createdAt, t);
  const saving = working === "discard";
  const label = saving ? "working" : remove ? "remove" : "discard";
  return <>
    <div {...scroll} className="pending-confirmation scrollbar-thin" role="region" aria-label={t("pendingRecovery.messageDetails")}>
      <Dialog.Description className="pending-note">{t("pendingRecovery.dropBody")}</Dialog.Description>
      <dl>
        <dt>{t("pendingRecovery.from")}</dt><dd>{source}</dd>
        <dt>{t("pendingRecovery.when")}</dt><dd>{day}{time && " · " + time}</dd>
        <dt>{t("pendingRecovery.folder")}</dt><dd><code dir="ltr" className="select-text">{workspace}</code></dd>
      </dl>
      <Message item={item} t={t} locked={locked} />
    </div>
    <footer>
      <button type="button" className="pending-cancel" data-testid="pending-recovery-cancel" disabled={locked}
        onClick={onCancel}>{t("chat.edit.cancel")}</button>
      <button type="button" className="pending-confirm ml-auto" data-testid="pending-recovery-confirm"
        disabled={blocked} onClick={onConfirm} aria-busy={saving}>
        {saving && <Loading />}{t("pendingRecovery." + label)}
      </button>
    </footer>
  </>;
}

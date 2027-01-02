import { useEffect, useRef, useState } from "react";
import { ArrowUp, Check, Copy, Pencil, X } from "lucide-react";
import { attachmentPartsOf, messageText, type ChatMessage, type ModelInfo } from "../../../../shared/ipc";
import { isScannedPdf, scanBlock, scanErrorKey } from "../../lib/scannedPdf";
import type { SearchHit } from "../../../../shared/sessionSearchIpc";
import { AttachmentStrip } from "../composer/AttachmentChips";
import { MessageForkMenu } from "./MessageForkMenu";
import { SearchExcerpt, SearchText } from "./SearchExcerpt";
import { searchPart } from "./searchPosition";

/** 用户气泡：悬停出复制；最近一条额外出编辑钮——编辑中气泡换为文本域，
 *  Enter 或发送图标钮确认（替换原消息重发，历史截断）、Esc 或取消图标钮退出。 */
export function UserBubble({
  t,
  message,
  searchHit,
  canEdit,
  editModel,
  onEditSend,
  onForkMessage,
  forkPending,
  forkRunning,
}: {
  t: (key: string) => string;
  message: ChatMessage;
  searchHit?: SearchHit;
  canEdit: boolean;
  editModel?: ModelInfo;
  onEditSend?: (text: string) => void | Promise<void>;
  onForkMessage?: (messageId: string) => void;
  forkPending?: boolean;
  forkRunning?: boolean;
}): React.JSX.Element {
  const text = messageText(message.parts);
  // 附件 part 独立于文本渲染（气泡内附件条：图像直显 + 文件 chip）；
  // 编辑视图中同样展示（编辑改文本，附件原样保留并可见）。
  const attachmentParts = attachmentPartsOf(message.parts);
  const part = searchPart(message, searchHit);
  const offset = searchHit && part?.type === "text" ? messageText(message.parts.slice(0, searchHit.partIndex)).length + searchHit.offset : undefined;
  const attachment = searchHit && part?.type === "attachment" ? {
    index: attachmentPartsOf(message.parts.slice(0, searchHit.partIndex)).length,
    excerpt: <SearchExcerpt t={t} hit={searchHit} />,
  } : undefined;
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(text);
  const areaRef = useRef<HTMLTextAreaElement>(null);
  const [checking, setChecking] = useState(false);
  const [issue, setIssue] = useState<string>();
  const scanned = attachmentParts.some(isScannedPdf);
  const blocked = editing && scanned ? scanBlock(draft, attachmentParts, editModel) : undefined;
  const disabled = !canEdit || checking || !!blocked || (!draft.trim() && !scanned);

  useEffect(() => {
    if (editing) {
      const el = areaRef.current;
      if (el) {
        el.focus();
        el.setSelectionRange(el.value.length, el.value.length);
      }
    }
  }, [editing]);

  const submit = (): void => {
    const next = draft.trim();
    if (disabled) return;
    if (scanned) {
      setChecking(true);
      setIssue(undefined);
      void Promise.resolve().then(() => onEditSend?.(next))
        .then(() => setEditing(false))
        .catch(error => { setIssue(scanErrorKey(error)); areaRef.current?.focus(); })
        .finally(() => setChecking(false));
      return;
    }
    setEditing(false);
    onEditSend?.(next);
  };

  const cancel = (): void => {
    if (checking) return;
    setIssue(undefined);
    setDraft(text);
    setEditing(false);
  };

  return (
    <div className="rise-in group/user-row flex flex-col items-end">
      {editing ? (
        <div className="flex w-full max-w-xl flex-col gap-2">
          {attachmentParts.length > 0 && <AttachmentStrip t={t} parts={attachmentParts} match={attachment} />}
          <textarea
            ref={areaRef}
            readOnly={checking}
            value={draft}
            rows={Math.min(8, draft.split("\n").length + 1)}
            onChange={(event) => { setIssue(undefined); setDraft(event.target.value); }}
            onKeyDown={(event) => {
              if (event.nativeEvent.isComposing || event.keyCode === 229 || event.repeat) return;
              if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
                event.preventDefault();
                submit();
              }
              if (event.key === "Escape") {
                event.preventDefault();
                cancel();
              }
            }}
            aria-label={t("chat.edit")}
            className="scrollbar-thin w-full resize-none rounded-xl border border-(--color-border-hover) bg-(--color-surface) px-4 py-3 leading-relaxed outline-none text-(--color-foreground)"
          />
          {(blocked || issue) && <div role="alert" className="text-(length:--font-size-small) text-(--color-tool-err)">{t(blocked ?? issue!)}</div>}
          {/* 编辑动作行：发送图标钮确认重发（与输入卡发送钮同图标）、取消图标钮退出。 */}
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              aria-label={t("chat.edit.send")}
              title={t("chat.edit.send")}
              disabled={disabled}
              onClick={submit}
              className="grid size-7 place-items-center rounded-md border border-(--color-border) bg-(--color-raised) text-(--color-foreground) hover:bg-(--color-hover) disabled:opacity-40"
            >
              <ArrowUp size={14} strokeWidth={2} />
            </button>
            <button
              type="button"
              aria-label={t("chat.edit.cancel")}
              disabled={checking}
              title={t("chat.edit.cancel")}
              onClick={cancel}
              className="grid size-7 place-items-center rounded-md text-(--color-muted) hover:bg-(--color-hover) hover:text-(--color-foreground)"
            >
              <X size={14} />
            </button>
          </div>
        </div>
      ) : (
        <div className="flex max-w-[min(100%,36rem)] flex-col gap-2 rounded-xl rounded-tr-[2px] border border-(--color-border) bg-(--color-surface) px-4 py-3 leading-relaxed whitespace-pre-wrap break-words text-(--color-foreground)">
          <AttachmentStrip t={t} parts={attachmentParts} match={attachment} />
          {searchHit && offset !== undefined ? <span><SearchText hit={searchHit} text={text} offset={offset} /></span> : text}
        </div>
      )}
      {!editing && (
        <div className="mt-1 flex items-center gap-1 opacity-0 transition-opacity group-hover/user-row:opacity-100 focus-within:opacity-100">
          <CopyButton t={t} text={text} />
          {onForkMessage && (
            <MessageForkMenu t={t} onFork={() => onForkMessage(message.id)} forkPending={forkPending} forkRunning={forkRunning} />
          )}
          {canEdit && (
            <button
              type="button"
              aria-label={t("chat.edit")}
              title={t("chat.edit")}
              onClick={() => {
                setDraft(text);
                setEditing(true);
              }}
              className="grid size-7 place-items-center rounded-md text-(--color-muted) hover:bg-(--color-hover) hover:text-(--color-foreground)"
            >
              <Pencil size={14} />
            </button>
          )}
        </div>
      )}
    </div>
  );
}

/** 悬停复制钮（用户气泡/助手动作行共用；dock 子代理对话视图复用）。 */
export function CopyButton({ t, text }: { t: (key: string) => string; text: string }): React.JSX.Element {
  const [copied, setCopied] = useState(false);
  return (
    <button
      type="button"
      aria-label={copied ? t("chat.copied") : t("chat.copy")}
      title={copied ? t("chat.copied") : t("chat.copy")}
      onClick={() => {
        void navigator.clipboard?.writeText(text).catch(() => undefined);
        setCopied(true);
        setTimeout(() => setCopied(false), 1500);
      }}
      className="grid size-7 place-items-center rounded-md text-(--color-muted) hover:bg-(--color-hover) hover:text-(--color-foreground)"
    >
      {copied ? <Check size={14} className="text-(--color-tool-ok)" /> : <Copy size={14} />}
    </button>
  );
}

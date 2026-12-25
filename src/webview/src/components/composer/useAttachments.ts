import { useCallback, useState, type RefObject } from "react";
import type { AttachmentDraftDto } from "../../../../shared/ipc";
import { MAX_ATTACHMENTS_PER_MESSAGE } from "@innocenceharness/attachment-runtime";
import { api } from "../../lib/ipc";

interface Options {
  t: (key: string) => string;
  visionSupported?: boolean;
  textareaRef: RefObject<HTMLTextAreaElement | null>;
}

/** 附件草稿：选择/拖放/粘贴导入、发送门控与失败恢复。 */
export function useAttachments({ t, visionSupported, textareaRef }: Options) {
  const [attachments, setAttachments] = useState<AttachmentDraftDto[]>([]);
  const [attachError, setAttachError] = useState<string | null>(null);
  const [dragOver, setDragOver] = useState(false);
  const [importing, setImporting] = useState(0);

  const hasImageAttachment = attachments.some((draft) =>
    draft.part.representations.some((representation) => representation.kind === "image"),
  );
  // 零表示的 PDF = 扫描件（页图发送暂不可用），与主进程门控同口径预阻断。
  const hasScannedPdf = attachments.some(
    (draft) => draft.part.source.mediaType === "application/pdf" && draft.part.representations.length === 0,
  );
  const visionBlocked = hasImageAttachment && visionSupported !== true;
  const sendBlocked = visionBlocked || hasScannedPdf || importing > 0;

  const importFiles = useCallback(async (files: readonly File[]): Promise<void> => {
    if (files.length === 0) return;
    setAttachError(null);
    setImporting((count) => count + files.length);
    try {
      for (const file of files) {
        try {
          const bytes = new Uint8Array(await file.arrayBuffer());
          const draft = await api.importAttachmentBytes(file.name || "attachment", bytes);
          // 件数上限显式报错（规格 §3：永不静默截断）。
          setAttachments((current) => {
            if (current.length >= MAX_ATTACHMENTS_PER_MESSAGE) {
              setAttachError(t("composer.attach.tooMany"));
              return current;
            }
            return [...current, draft];
          });
        } catch (error) {
          setAttachError(error instanceof Error ? error.message : String(error));
        }
      }
    } finally {
      setImporting((count) => Math.max(0, count - files.length));
      requestAnimationFrame(() => textareaRef.current?.focus());
    }
  }, [t, textareaRef]);

  const removeAttachment = useCallback((draft: AttachmentDraftDto): void => {
    setAttachments((current) => current.filter((item) => item !== draft));
  }, []);

  const clearAttachments = useCallback((): void => {
    setAttachments([]);
    setAttachError(null);
  }, []);

  const restoreAttachments = useCallback((drafts: AttachmentDraftDto[]): void => {
    setAttachments(drafts);
    setAttachError(null);
  }, []);

  return {
    attachments,
    attachError,
    dragOver,
    setDragOver,
    importing,
    visionBlocked,
    hasScannedPdf,
    sendBlocked,
    importFiles,
    removeAttachment,
    clearAttachments,
    restoreAttachments,
  };
}

import { useCallback, useLayoutEffect, useRef, useState, type RefObject } from "react";
import type { AttachmentDraftDto } from "../../../../shared/ipc";
import { MAX_ATTACHMENTS_PER_MESSAGE } from "@innocenceharness/attachment-runtime";
import { api } from "../../lib/ipc";
import type { ComposerDraftOwner } from "../../state/composerDrafts";

interface Options {
  t: (key: string) => string;
  visionSupported?: boolean;
  textareaRef: RefObject<HTMLTextAreaElement | null>;
  initialAttachments?: readonly AttachmentDraftDto[];
  draftOwner?: () => ComposerDraftOwner | null;
  onAttachmentsChange: (attachments: readonly AttachmentDraftDto[]) => void;
}

/** 附件草稿：选择/拖放/粘贴导入、发送门控与失败恢复。 */
export function useAttachments({ t, visionSupported, textareaRef, initialAttachments, draftOwner, onAttachmentsChange }: Options) {
  const [attachments, setAttachments] = useState<AttachmentDraftDto[]>(() => [...initialAttachments ?? []]);
  const attachmentsRef = useRef(attachments);
  const [attachError, setAttachError] = useState<string | null>(null);
  const [dragOver, setDragOver] = useState(false);
  const [importing, setImporting] = useState(0);
  const mounted = useRef(false);
  const onChangeRef = useRef(onAttachmentsChange);
  onChangeRef.current = onAttachmentsChange;

  useLayoutEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const updateAttachments = useCallback((next: readonly AttachmentDraftDto[]): void => {
    if (!mounted.current) return;
    attachmentsRef.current = [...next];
    setAttachments(attachmentsRef.current);
    onChangeRef.current(attachmentsRef.current);
  }, []);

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
    if (files.length === 0 || !mounted.current) return;
    const appendImported = draftOwner?.()?.beginImport();
    setAttachError(null);
    setImporting((count) => count + files.length);
    try {
      for (const file of files) {
        try {
          const bytes = new Uint8Array(await file.arrayBuffer());
          if (!mounted.current) return;
          const draft = await api.importAttachmentBytes(file.name || "attachment", bytes);
          if (!mounted.current) {
            appendImported?.(draft);
            return;
          }
          // 件数上限显式报错（规格 §3：永不静默截断）。
          const current = attachmentsRef.current;
          if (current.length >= MAX_ATTACHMENTS_PER_MESSAGE) {
            setAttachError(t("composer.attach.tooMany"));
            continue;
          }
          updateAttachments([...current, draft]);
        } catch (error) {
          if (mounted.current) setAttachError(error instanceof Error ? error.message : String(error));
        }
      }
    } finally {
      if (mounted.current) {
        setImporting((count) => Math.max(0, count - files.length));
        requestAnimationFrame(() => textareaRef.current?.focus());
      }
    }
  }, [draftOwner, t, textareaRef, updateAttachments]);

  const removeAttachment = useCallback((draft: AttachmentDraftDto): void => {
    updateAttachments(attachmentsRef.current.filter((item) => item !== draft));
  }, [updateAttachments]);

  const clearAttachments = useCallback((): void => {
    updateAttachments([]);
    setAttachError(null);
  }, [updateAttachments]);

  const restoreAttachments = useCallback((drafts: AttachmentDraftDto[]): void => {
    updateAttachments(drafts);
    setAttachError(null);
  }, [updateAttachments]);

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

import { useCallback, useLayoutEffect, useRef, useState, type RefObject } from "react";
import type { AttachmentDraftDto, AttachmentRepresentation, ModelInfo } from "../../../../shared/ipc";
import { checkImportSize, MAX_ATTACHMENTS_PER_MESSAGE, MAX_PDF_PAGES } from "@innocenceharness/attachment-runtime";
import { api } from "../../lib/ipc";
import { isScannedPdf, scanBlock, scanErrorKey } from "../../lib/scannedPdf";
import type { ComposerDraftOwner } from "../../state/composerDrafts";

interface Options {
  t: (key: string) => string;
  visionSupported?: boolean;
  model?: ModelInfo;
  text: string;
  textareaRef: RefObject<HTMLTextAreaElement | null>;
  initialAttachments?: readonly AttachmentDraftDto[];
  draftOwner?: () => ComposerDraftOwner | null;
  onAttachmentsChange: (attachments: readonly AttachmentDraftDto[]) => void;
}

/** 附件草稿：选择/拖放/粘贴导入、发送门控与失败恢复。 */
export function useAttachments({ t, visionSupported, model, text, textareaRef, initialAttachments, draftOwner, onAttachmentsChange }: Options) {
  const [attachments, setAttachments] = useState<AttachmentDraftDto[]>(() => [...initialAttachments ?? []]);
  const attachmentsRef = useRef(attachments);
  const [attachError, setAttachError] = useState<string | null>(null);
  const [dragOver, setDragOver] = useState(false);
  const [importing, setImporting] = useState(0);
  const [missing, setMissing] = useState<ReadonlySet<AttachmentDraftDto>>(new Set());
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
    setMissing(items => items.size ? new Set(next.filter(item => items.has(item))) : items);
    setAttachments(attachmentsRef.current);
    onChangeRef.current(attachmentsRef.current);
  }, []);

  const hasImageAttachment = attachments.some((draft) =>
    draft.part.representations.some((representation) => representation.kind === "image"),
  );
  const scanIssue = scanBlock(text, attachments.map(item => item.part), model, visionSupported);
  const blockedReason = scanIssue ?? (missing.size ? "composer.attach.imageGone" :
    hasImageAttachment && (visionSupported ?? model?.vision) !== true ? "composer.attach.visionBlocked" : undefined);
  const sendBlocked = !!blockedReason || importing > 0;

  const importFiles = useCallback(async (files: readonly File[]): Promise<void> => {
    if (files.length === 0 || !mounted.current) return;
    const appendImported = draftOwner?.()?.beginImport();
    setAttachError(null);
    setImporting((count) => count + files.length);
    try {
      for (const file of files) {
        try {
          if (checkImportSize(file.name, file.size)) {
            setAttachError(t("composer.attach.maxSize"));
            continue;
          }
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
          if (!mounted.current) return;
          const message = error instanceof Error ? error.message : String(error);
          // 页数上限在导入阶段即被拒绝，未到选页弹窗。
          setAttachError(message.includes("PDF 页数超过上限") ? t("composer.attach.maxPages").replace("{n}", String(MAX_PDF_PAGES)) : message);
        }
      }
    } finally {
      if (mounted.current) {
        setImporting((count) => Math.max(0, count - files.length));
        requestAnimationFrame(() => textareaRef.current?.focus());
      }
    }
  }, [draftOwner, t, textareaRef, updateAttachments]);

  const removeAttachment = useCallback((draft: AttachmentDraftDto, index: number): void => {
    if (attachmentsRef.current[index] !== draft) return;
    updateAttachments(attachmentsRef.current.filter((_, position) => position !== index));
    setAttachError(null);
  }, [updateAttachments]);

  const setPages = (draft: AttachmentDraftDto, index: number, pages: AttachmentRepresentation[]) => {
    const current = attachmentsRef.current;
    if (!mounted.current || draftOwner?.()?.isActive() === false || current[index] !== draft || !pages.length) return;
    const next = [...current];
    next[index] = {
      part: { ...draft.part, representations: pages },
      preview: { kind: "image", thumbnailKey: pages[0]!.content.key },
      warnings: [],
    };
    updateAttachments(next);
    setAttachError(null);
  };

  const clearAttachments = useCallback((): void => {
    updateAttachments([]);
    setAttachError(null);
  }, [updateAttachments]);

  const restoreAttachments = useCallback((drafts: AttachmentDraftDto[], cause: unknown): void => {
    updateAttachments(drafts);
    setAttachError(drafts.some(draft => isScannedPdf(draft.part)) ? t(scanErrorKey(cause)) : null);
  }, [updateAttachments, t]);

  return {
    attachments,
    attachError,
    dragOver,
    setDragOver,
    importing,
    blockedReason,
    sendBlocked,
    importFiles,
    removeAttachment,
    setPages,
    markMissing: (draft: AttachmentDraftDto) => {
      if (attachmentsRef.current.includes(draft)) setMissing(items => new Set(items).add(draft));
    },
    clearAttachments,
    restoreAttachments,
  };
}

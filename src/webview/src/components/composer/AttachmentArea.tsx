import type { AttachmentDraftDto, AttachmentRepresentation } from "../../../../shared/ipc";
import { AttachmentChip } from "./AttachmentChips";
import { PdfAttachment } from "./PdfAttachment";

interface Props {
  t: (key: string) => string;
  attachments: AttachmentDraftDto[];
  attachError: string | null;
  blockedReason?: string;
  importing: number;
  onRemove: (draft: AttachmentDraftDto, index: number) => void;
  onPages: (draft: AttachmentDraftDto, index: number, pages: AttachmentRepresentation[]) => void;
  onMissing: (draft: AttachmentDraftDto) => void;
}

/** 附件草稿区：chip 行 + 导入错误 / 发送阻断提示行。 */
export function AttachmentArea({
  t,
  attachments,
  attachError,
  blockedReason,
  importing,
  onRemove,
  onPages,
  onMissing,
}: Props): React.JSX.Element | null {
  if (attachments.length === 0 && attachError === null && importing === 0) {
    return null;
  }
  return (
    <div className="mb-2 flex flex-col gap-1.5">
      {attachments.length > 0 && (
        <div className="scan-attachments scrollbar-thin flex flex-wrap gap-1.5">
          {attachments.map((draft, index) => draft.part.source.mediaType === "application/pdf" ?
            <PdfAttachment key={`${draft.part.source.key}#${index}`} t={t} part={draft.part}
              onMissing={() => onMissing(draft)}
              onRemove={() => onRemove(draft, index)} onApply={pages => onPages(draft, index, pages)} /> : (
            <AttachmentChip
              key={`${draft.part.source.key}#${index}`}
              draft={draft}
              removeLabel={t("composer.attach.remove")}
              onRemove={() => onRemove(draft, index)}
            />
          ))}
        </div>
      )}
      {attachError !== null && <div className="text-(length:--font-size-meta) text-(--color-tool-err)">{attachError}</div>}
      {attachments.some(({ part }) => part.source.mediaType === "application/pdf" && part.representations.some(rep => rep.kind === "text")) && (
        <p className="text-(length:--font-size-meta) text-(--color-muted)">{t("composer.attach.mixedText")}</p>
      )}
      {blockedReason && (
        <div role="status" className="text-(length:--font-size-meta) text-(--color-mode-accent)">{t(blockedReason)}</div>
      )}
      {importing > 0 && (
        <div className="text-(length:--font-size-meta) text-(--color-muted)">{t("composer.attach.importing")}</div>
      )}
    </div>
  );
}

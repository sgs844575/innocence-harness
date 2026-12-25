import type { AttachmentDraftDto } from "../../../../shared/ipc";
import { AttachmentChip } from "./AttachmentChips";

interface Props {
  t: (key: string) => string;
  attachments: AttachmentDraftDto[];
  attachError: string | null;
  visionBlocked: boolean;
  hasScannedPdf: boolean;
  importing: number;
  onRemove: (draft: AttachmentDraftDto) => void;
}

/** 附件草稿区：chip 行 + 导入错误 / 发送阻断提示行。 */
export function AttachmentArea({
  t,
  attachments,
  attachError,
  visionBlocked,
  hasScannedPdf,
  importing,
  onRemove,
}: Props): React.JSX.Element | null {
  if (attachments.length === 0 && attachError === null && !visionBlocked && !hasScannedPdf && importing === 0) {
    return null;
  }
  return (
    <div className="mb-2 flex flex-col gap-1.5">
      {attachments.length > 0 && (
        <div className="flex flex-wrap gap-1.5">
          {attachments.map((draft, index) => (
            <AttachmentChip
              key={`${draft.part.source.key}#${index}`}
              draft={draft}
              removeLabel={t("composer.attach.remove")}
              onRemove={() => onRemove(draft)}
            />
          ))}
        </div>
      )}
      {attachError !== null && <div className="text-(length:--font-size-meta) text-(--color-tool-err)">{attachError}</div>}
      {visionBlocked && (
        <div className="text-(length:--font-size-meta) text-(--color-mode-accent)">{t("composer.attach.visionBlocked")}</div>
      )}
      {hasScannedPdf && !visionBlocked && (
        <div className="text-(length:--font-size-meta) text-(--color-mode-accent)">{t("composer.attach.scannedPdf")}</div>
      )}
      {importing > 0 && (
        <div className="text-(length:--font-size-meta) text-(--color-muted)">{t("composer.attach.importing")}</div>
      )}
    </div>
  );
}

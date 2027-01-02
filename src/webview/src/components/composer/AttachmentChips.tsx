// 附件 chip 展示（输入卡草稿区与用户气泡共用）：图像走内容协议直显
//（innocenceharness-content://obj/<key>），其余类型文件 chip（图标 + 名称）。
import { FileText, X } from "lucide-react";
import type { AttachmentDraftDto, AttachmentPart } from "../../../../shared/ipc";
import { isScannedPdf, type Translate } from "../../lib/scannedPdf";
import { contentUrl } from "./contentUrl";
import { PdfAttachment } from "./PdfAttachment";
export { contentUrl };

/** 附件的首个图像表示键（气泡缩略直显用；无图像表示返回 undefined）。 */
export function imagePreviewKey(part: AttachmentPart): string | undefined {
  return part.representations.find((representation) => representation.kind === "image")?.content.key;
}

/** 用户气泡里的附件条：图像缩略 + 文件 chip。 */
export function AttachmentStrip({ t, parts, match }: { t: Translate; parts: readonly AttachmentPart[]; match?: { index: number; excerpt: React.ReactNode } }): React.JSX.Element | null {
  if (parts.length === 0) return null;
  return (
    <div className="flex flex-wrap justify-end gap-2">
      {parts.map((part, index) => {
        const imageKey = imagePreviewKey(part);
        const selected = match?.index === index;
        const key = part.source.key + ":" + index;
        const chip = isScannedPdf(part) ? <PdfAttachment key={key} t={t} part={part} /> : imageKey !== undefined ? (
            <img
              key={key}
              src={contentUrl(imageKey)}
              alt={part.name}
              className="max-h-40 max-w-64 rounded-lg border border-(--color-border) object-contain"
            />
        ) : (
          <span
            key={key}
            className={"flex max-w-full items-center gap-1.5 rounded-lg border bg-(--color-raised) px-2 py-1 text-[12px] text-(--color-foreground) " + (selected ? "border-(--color-accent)" : "border-(--color-border)")}
          >
            <FileText size={12} strokeWidth={1.5} className="shrink-0 text-(--color-muted)" />
            <span className="max-w-48 truncate">{part.name}</span>
          </span>
        );
        return selected ? <div key={key} data-search-attachment={index} className="flex min-w-0 max-w-[528px] flex-col items-end gap-1">
          {chip}
          {match.excerpt}
        </div> : chip;
      })}
    </div>
  );
}

/** 输入卡草稿 chip：缩略图/图标 + 名称 + 警告角标 + 移除钮。 */
export function AttachmentChip({
  draft,
  onRemove,
  removeLabel,
}: {
  draft: AttachmentDraftDto;
  onRemove: () => void;
  removeLabel: string;
}): React.JSX.Element {
  const thumbnail = draft.preview.kind === "image" ? draft.preview.thumbnailKey : undefined;
  const warning = draft.warnings.join("；");
  return (
    <span
      className={`flex items-center gap-1.5 rounded-lg border px-1.5 py-1 text-[12px] ${
        warning ? "border-(--color-border-hover)" : "border-(--color-border)"
      } bg-(--color-raised) text-(--color-foreground)`}
      title={warning || draft.part.name}
    >
      {thumbnail ? (
        <img src={contentUrl(thumbnail)} alt="" className="size-6 shrink-0 rounded object-cover" />
      ) : (
        <FileText size={13} strokeWidth={1.5} className="shrink-0 text-(--color-muted)" />
      )}
      <span className="max-w-40 truncate">{draft.part.name}</span>
      {warning && <span className="shrink-0 text-(--color-mode-accent)">!</span>}
      <button
        type="button"
        aria-label={removeLabel}
        title={removeLabel}
        onClick={onRemove}
        className="grid size-4 shrink-0 place-items-center rounded text-(--color-muted) hover:bg-(--color-hover) hover:text-(--color-foreground)"
      >
        <X size={11} strokeWidth={2} />
      </button>
    </span>
  );
}

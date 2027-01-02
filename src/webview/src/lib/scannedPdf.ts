import { checkMessageAttachmentCount, formatBytes, MAX_ATTACHMENT_BYTES, MAX_PDF_PAGES } from "@innocenceharness/attachment-runtime";
import { estimateInputTokens, inputLimit, isContentRef } from "@innocenceharness/harness-session";
import type { AttachmentPart, AttachmentRepresentation, ModelInfo } from "../../../shared/ipc";

export type Translate = (key: string) => string;

export function isScannedPdf(part: AttachmentPart) {
  return part.source.mediaType === "application/pdf" &&
    (!part.representations.length || part.representations.some(rep => rep.kind === "image"));
}

export function pageImage(rep: AttachmentRepresentation, page: number, sourceKey: string) {
  return Number.isInteger(page) && page > 0 && page <= MAX_PDF_PAGES &&
    rep?.kind === "image" && rep.page === page && isContentRef(rep.content) &&
    rep.content.key !== sourceKey && rep.content.mediaType === "image/png" && Number.isSafeInteger(rep.content.byteLength) &&
    rep.content.byteLength > 0 && rep.content.byteLength <= MAX_ATTACHMENT_BYTES;
}

/** 历史和恢复的草稿必须保留原有页序。无效序列要求用户重新选择，不擅自删页或重排。 */
export function scanPageNumbers(part: AttachmentPart): number[] | undefined {
  const pages: number[] = [];
  for (const rep of part.representations) {
    const page = rep.page;
    if (page === undefined || !pageImage(rep, page, part.source.key) || page <= (pages.at(-1) ?? 0)) return;
    pages.push(page);
  }
  return pages;
}

export function pageNames(pages: readonly number[], t: Translate) {
  return pages.length === 1 ? t("composer.attach.pnum").replace("{n}", String(pages[0])) :
    t("composer.attach.pageNames").replace("{numbers}", pages.join(t("composer.attach.separator")));
}

export function scanSize(part: AttachmentPart) {
  return formatBytes(part.source.byteLength).replace(" KB", " KiB").replace(" MB", " MiB");
}

export function scanErrorKey(error: unknown, fallback = "errorSend") {
  const message = error instanceof Error ? error.message : "";
  if (message.includes("source-missing")) return "composer.attach.missingHint";
  if (message.includes("page-invalid")) return "composer.attach.badPages";
  if (message.includes("model-input-limit")) return "composer.attach.reasonLimit";
  if (message.includes("model-image-required")) return "composer.attach.reasonNo";
  if (message.includes("page-failed")) return "composer.attach.imageGone";
  return "composer.attach." + fallback;
}

/** 只预判当前草稿的最低输入需求。完整上下文和实际送达能力由宿主在每次执行前复核。 */
export function scanBlock(text: string, parts: readonly AttachmentPart[], model?: ModelInfo, vision = model?.vision) {
  const scans = parts.filter(isScannedPdf);
  if (!scans.length) return;
  if (checkMessageAttachmentCount(parts.length)) return "composer.attach.tooMany";
  if (scans.some(part => part.source.byteLength > MAX_ATTACHMENT_BYTES)) return "composer.attach.maxSize";
  if (scans.some(part => !scanPageNumbers(part))) return "composer.attach.badPages";
  if (scans.some(part => !part.representations.length)) return "composer.attach.scannedPdf";
  if (vision !== true || model?.vision === false || model?.inputModalities && !model.inputModalities.includes("image")) {
    if (model?.pdf || model?.inputModalities?.includes("document")) return "composer.attach.reasonDoc";
    return vision === false || model?.vision === false || model?.inputModalities ? "composer.attach.reasonNo" : "composer.attach.reasonUnknown";
  }
  if (!model) return;
  // 草稿只看确定的窗口和输入上限。实际生效的思考档位及保留量由宿主在发送前统一计算。
  const limit = inputLimit({ contextWindow: model.contextWindow, maxInput: model.maxInput });
  if (estimateInputTokens([{ role: "user", parts: [{ type: "text", text: text.trim() }, ...parts] }]) > limit) {
    return "composer.attach.reasonLimit";
  }
}

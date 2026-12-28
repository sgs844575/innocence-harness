import { DOCUMENT_PREVIEW_TYPE, type DocumentPreview } from "@innocenceharness/attachment-runtime";
import { attachmentStore } from "./attachments";

// 只开放已提取的静态预览。渲染层无法通过此接口读取任意原始附件或任意路径。
function validPreview(data: unknown): data is DocumentPreview {
  if (!data || typeof data !== "object") return false;
  const preview = data as Partial<DocumentPreview>;
  if (typeof preview.truncated !== "boolean") return false;
  if (preview.kind === "table") {
    return Array.isArray(preview.sheets) && preview.sheets.length <= 16 && preview.sheets.every((sheet) =>
      typeof sheet?.name === "string" && Array.isArray(sheet.rows) && sheet.rows.length <= 500 &&
      sheet.rows.every((row) => Array.isArray(row) && row.length <= 50 && row.every((cell) => typeof cell === "string")));
  }
  return (preview.kind === "document" || preview.kind === "slides" || preview.kind === "pdf") &&
    Array.isArray(preview.sections) && preview.sections.length <= 2000 && preview.sections.every((section) =>
      Number.isSafeInteger(section?.number) && section.number > 0 && typeof section.text === "string");
}

export async function readDocumentPreview(key: unknown): Promise<DocumentPreview | null> {
  if (typeof key !== "string" || !/^sha256:[0-9a-f]{64}$/.test(key)) return null;
  try {
    const store = attachmentStore();
    const entry = (await store.entries()).get(key);
    if (entry?.mediaType !== DOCUMENT_PREVIEW_TYPE || entry.byteLength > 1024 * 1024) return null;
    const data: unknown = JSON.parse(new TextDecoder().decode(await store.get(key)));
    return validPreview(data) ? data : null;
  } catch {
    return null;
  }
}

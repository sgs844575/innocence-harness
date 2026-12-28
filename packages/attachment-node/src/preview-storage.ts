import type { FileHandle } from "node:fs/promises";
import { DOCUMENT_PREVIEW_TYPE, MAX_ATTACHMENT_BYTES, type DocumentPreview } from "@innocenceharness/attachment-runtime";
import type { ContentRef } from "@innocenceharness/harness-session";
import { readPrefix } from "./read-image";

/** 解包前约束实际读取的字节数，拒绝探测期间文件增长或截断。 */
export async function readDocumentBytes(file: FileHandle, size: number): Promise<Buffer> {
  if (size > MAX_ATTACHMENT_BYTES) throw new Error("Document exceeds the preview size limit.");
  const bytes = await readPrefix(file, size + 1);
  if (bytes.length !== size) throw new Error("Document changed during reading.");
  return bytes;
}

export type StorePreview = (
  bytes: Uint8Array, mediaType: string,
) => Promise<{ key: string; byteLength: number }>;

/** 快照只含有限的段落、页或表格数据，原始文档和预览正文都不进入事件。 */
export async function storeDocumentPreview(preview: DocumentPreview, store: StorePreview): Promise<ContentRef> {
  const bytes = Buffer.from(JSON.stringify(preview), "utf8");
  const { key, byteLength } = await store(bytes, DOCUMENT_PREVIEW_TYPE);
  return { key, byteLength, mediaType: DOCUMENT_PREVIEW_TYPE };
}

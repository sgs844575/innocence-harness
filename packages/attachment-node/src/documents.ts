import { MAX_ATTACHMENT_BYTES, type DocumentPreview } from "@innocenceharness/attachment-runtime";

const FORMATS = new Set([".doc", ".docx", ".pptx", ".xls", ".xlsx", ".csv", ".tsv"]);
const COMPOUND_HEADER = Buffer.from("d0cf11e0a1b11ae1", "hex");

export function isDocumentExtension(extension: string): boolean {
  return FORMATS.has(extension.toLowerCase());
}

/** 工作区浏览和读取工具共用的有界静态预览。解码异常不回显文件内容。 */
export async function parseDocumentPreview(bytes: Uint8Array, extension: string): Promise<DocumentPreview> {
  const ext = extension.toLowerCase();
  if (!isDocumentExtension(ext)) throw new Error("Unsupported document format.");
  if (bytes.byteLength > MAX_ATTACHMENT_BYTES) throw new Error("Document exceeds the 25 MiB limit.");
  const data = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  try {
    if (ext === ".doc" || ext === ".xls") {
      if (data.length < 512 || !data.subarray(0, 8).equals(COMPOUND_HEADER)) throw new Error("Invalid header.");
    }
    if (ext === ".doc" || ext === ".docx" || ext === ".pptx") {
      const { parseTextDocument } = await import("./document-text");
      return await parseTextDocument(data, ext);
    }
    const { parseTable } = await import("./document-table");
    return await parseTable(data, ext);
  } catch {
    throw new Error("Cannot preview this document. Check its format, size, integrity and password protection.");
  }
}

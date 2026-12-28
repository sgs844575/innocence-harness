// PDF 文本抽取（规格 §2/§9 默认路径）：pdfjs-dist 按页抽取文本，页间拼接为
// 单一文本表示（页标记分隔）；页数超限拒绝导入；无可抽取文本（扫描件）以
// 警告 + 二进制引用落地，发送侧门控再拒绝。页图渲染是显式选送路径，本波
// 未实现（诚实边界：UI 不提供页选择）。
import { MAX_PDF_PAGES, type DocumentPreview } from "@innocenceharness/attachment-runtime";
import type { PDFDocumentProxy } from "pdfjs-dist";

export interface PdfTextExtract {
  text: string;
  pageCount: number;
  /** 全文零可抽取字符（扫描/纯图形 PDF）。 */
  scanned: boolean;
}

async function openPdf(bytes: Uint8Array) {
  const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
  return pdfjs.getDocument({ data: new Uint8Array(bytes), useSystemFonts: false }).promise;
}

async function pageText(doc: PDFDocumentProxy, pageNumber: number): Promise<string> {
  const page = await doc.getPage(pageNumber);
  try {
    const content = await page.getTextContent();
    return content.items.map((item) => "str" in item ? item.str + (item.hasEOL ? "\n" : " ") : "")
      .join("").replace(/[ \t]+/g, " ").trim();
  } finally {
    page.cleanup();
  }
}

/** 指定页只读该页。整份文档的预览有界，实际页数仍可用于 Read 逐页查询。 */
export async function extractPdfPreview(bytes: Uint8Array, page?: number, metadataOnly = false) {
  const doc = await openPdf(bytes);
  try {
    const pageCount = doc.numPages;
    if (page !== undefined && (!Number.isInteger(page) || page < 1 || page > pageCount)) {
      throw new Error(`PDF 页码越界：共 ${pageCount} 页，page=${page} 无效`);
    }
    const preview: Extract<DocumentPreview, { sections: unknown }> = { kind: "pdf", sections: [], truncated: false };
    if (!metadataOnly) {
      const last = page ?? Math.min(pageCount, 30);
      preview.truncated = page === undefined && last < pageCount;
      let remaining = 100_000;
      for (let number = page ?? 1; number <= last; number++) {
        const text = await pageText(doc, number);
        preview.sections.push({ number, text: text.slice(0, remaining) });
        remaining -= text.length;
        if (remaining <= 0) {
          preview.truncated ||= remaining < 0 || number < last;
          break;
        }
      }
    }
    return { pageCount, preview };
  } finally {
    await doc.destroy();
  }
}

export async function extractPdfText(bytes: Uint8Array): Promise<PdfTextExtract> {
  const doc = await openPdf(bytes);
  try {
    const pageCount = doc.numPages;
    if (pageCount > MAX_PDF_PAGES) {
      throw new Error(`PDF 页数超过上限（${pageCount} > ${MAX_PDF_PAGES}）`);
    }
    const pages: string[] = [];
    for (let pageNumber = 1; pageNumber <= pageCount; pageNumber += 1) {
      pages.push(await pageText(doc, pageNumber));
    }
    const total = pages.reduce((sum, page) => sum + page.length, 0);
    const text = pages
      .map((page, index) => `--- 第 ${index + 1} 页 ---\n${page}`)
      .join("\n\n");
    return { text, pageCount, scanned: total === 0 };
  } finally {
    await doc.destroy();
  }
}

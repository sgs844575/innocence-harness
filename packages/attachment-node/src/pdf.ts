// 默认按页提取文本，扫描件保留原件。只有显式选择的页面才会生成图像表示。
import { MAX_ATTACHMENT_BYTES, MAX_IMAGE_EDGE, MAX_PDF_PAGES, type DocumentPreview } from "@innocenceharness/attachment-runtime";
import type { PDFDocumentProxy } from "pdfjs-dist";
import { estimateImageTokens } from "./images";

export interface PdfTextExtract {
  text: string;
  pageCount: number;
  /** 全文零可抽取字符（扫描/纯图形 PDF）。 */
  scanned: boolean;
}

async function openPdf(bytes: Uint8Array, strict = false) {
  const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
  const task = pdfjs.getDocument({
    data: new Uint8Array(bytes), useSystemFonts: false, useWorkerFetch: false,
    stopAtErrors: strict, verbosity: pdfjs.VerbosityLevel.ERRORS,
  });
  try { return await task.promise; }
  catch (error) {
    await task.destroy().catch(() => undefined);
    throw error;
  }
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

type Render = Parameters<Awaited<ReturnType<PDFDocumentProxy["getPage"]>>["render"]>[0];
interface PageSurface {
  canvas: NonNullable<Render["canvas"]> & { toBuffer(format: "image/png"): Buffer };
}
interface PageFactory {
  create(width: number, height: number): PageSurface;
  destroy(surface: PageSurface): void;
}

/** 逐页交给调用者入库或复核，任一步失败即中止。使用当前解析实例的绘图工厂，避免跨版本混用原生对象。 */
export async function renderPdfPages(
  bytes: Uint8Array, pages: readonly number[],
  receive: (page: number, png: Uint8Array, estimatedTokens: number) => Promise<void>,
): Promise<void> {
  if (bytes.byteLength > MAX_ATTACHMENT_BYTES || !pages.length || pages.length > MAX_PDF_PAGES) throw new Error("page-invalid");
  const doc = await openPdf(bytes, true);
  try {
    if (doc.numPages > MAX_PDF_PAGES || pages.some((n, i) =>
      !Number.isInteger(n) || n < 1 || n > doc.numPages || n <= (pages[i - 1] ?? 0))) throw new Error("page-invalid");
    const factory = doc.canvasFactory as PageFactory;
    for (const number of pages) {
      const page = await doc.getPage(number);
      try {
        const base = page.getViewport({ scale: 1 });
        const longest = Math.max(base.width, base.height);
        if (!(longest > 0 && Number.isFinite(longest))) throw new Error("page-failed");
        const viewport = page.getViewport({ scale: Math.min(2, MAX_IMAGE_EDGE / longest) });
        const width = Math.min(MAX_IMAGE_EDGE, Math.ceil(viewport.width));
        const height = Math.min(MAX_IMAGE_EDGE, Math.ceil(viewport.height));
        const surface = factory.create(width, height);
        try {
          await page.render({ canvas: surface.canvas, viewport }).promise;
          await receive(number, surface.canvas.toBuffer("image/png"), estimateImageTokens(width, height));
        } finally { factory.destroy(surface); }
      } finally { page.cleanup(); }
    }
  } finally { await doc.destroy(); }
}

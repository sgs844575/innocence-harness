import { constants } from "node:buffer";
import { createHash } from "node:crypto";
import { extractPdfText, renderPdfPages, sniffMedia, type FsContentStore } from "@innocenceharness/attachment-node";
import { MAX_ATTACHMENT_BYTES, MAX_PDF_PAGES } from "@innocenceharness/attachment-runtime";
import { isContentRef } from "@innocenceharness/harness-session";
import type { AttachmentPart, AttachmentRepresentation, ContentRef } from "../shared/ipc";
import { appDataRoot } from "./appDataRoot";
import { readVerifiedAttachment } from "./pendingAttachments";

interface PdfInfo {
  count: number;
  text?: ContentRef;
  pages: Map<number, ContentRef>;
}

function identify(bytes: Uint8Array, mediaType: string, estimatedTokens: number): ContentRef {
  const key = "sha256:" + createHash("sha256").update(bytes).digest("hex");
  return { key, byteLength: bytes.byteLength, mediaType, estimatedTokens };
}

function same(actual: ContentRef, expected: ContentRef) {
  return actual.key === expected.key && actual.byteLength === expected.byteLength &&
    actual.mediaType === expected.mediaType && actual.estimatedTokens === expected.estimatedTokens;
}

function pageNumbers(items: readonly AttachmentRepresentation[], count: number): number[] {
  if (!items.length || items.length > count) throw new Error("page-invalid");
  const pages: number[] = [];
  for (const { page, content, kind } of items) {
    if (!page || !Number.isInteger(page) || page <= (pages.at(-1) ?? 0) || page > count ||
        kind !== "image" || content.mediaType !== "image/png" || !Number.isSafeInteger(content.estimatedTokens) ||
        content.byteLength > MAX_ATTACHMENT_BYTES || !Number.isSafeInteger(content.byteLength)) throw new Error("page-invalid");
    pages.push(page);
  }
  return pages;
}

/** 附件最终会被编码进同一个请求字符串。超过运行时上限前拒绝，避免展开多个巨大图像。 */
export function pagePayloadFits(parts: readonly AttachmentPart[]) {
  let size = 0;
  for (const part of parts) {
    for (const item of part.representations) {
      if (item.kind === "image") size += Math.ceil(item.content.byteLength / 3) * 4;
    }
  }
  return size < constants.MAX_STRING_LENGTH;
}

/** 缓存仅含少量已核实的引用，不保留文件、解析器或图像。重启后可从原件按需重建。 */
export function createScannedPages(storeForRoot: () => FsContentStore) {
  const cache = new Map<string, PdfInfo>();
  let queue: Promise<void> = Promise.resolve();

  function serial<T>(action: () => Promise<T>) {
    const next = queue.then(action);
    queue = next.then(() => undefined, () => undefined);
    return next;
  }

  async function open(source: ContentRef) {
    const root = appDataRoot();
    const store = storeForRoot();
    try {
      if (!isContentRef(source) || source.mediaType !== "application/pdf" || source.byteLength > MAX_ATTACHMENT_BYTES ||
          !Number.isSafeInteger(source.byteLength)) throw new Error();
      const bytes = await readVerifiedAttachment(root, store, source.key, source.byteLength);
      if (sniffMedia(bytes).kind !== "pdf") throw new Error();
      let info = cache.get(source.key);
      if (!info) {
        const pdf = await extractPdfText(bytes);
        if (!pdf.pageCount || pdf.pageCount > MAX_PDF_PAGES) throw new Error();
        info = {
          count: pdf.pageCount, pages: new Map(),
          ...(!pdf.scanned && { text: identify(Buffer.from(pdf.text, "utf8"), "text/plain", Math.ceil(pdf.text.length / 4)) }),
        };
        if (cache.size >= 12) cache.delete(cache.keys().next().value!);
        cache.set(source.key, info);
      }
      const current = () => {
        if (root !== appDataRoot()) throw new Error("source-missing");
      };
      current();
      return { info, bytes, current, store, root };
    } catch { throw new Error("source-missing"); }
  }

  async function count(source: ContentRef) {
    const { info } = await open(source);
    if (info.text) throw new Error("source-missing");
    return info.count;
  }

  async function render(source: ContentRef, page: number): Promise<AttachmentRepresentation> {
    if (!Number.isInteger(page) || page < 1 || page > MAX_PDF_PAGES) throw new Error("page-invalid");
    const { info, bytes, current, store, root } = await open(source);
    if (info.text) throw new Error("source-missing");
    if (page > info.count) throw new Error("page-invalid");
    try {
      const cached = info.pages.get(page);
      if (!cached || !await store.has(cached.key)) {
        await renderPdfPages(bytes, [page], async (_, png, estimatedTokens) => {
          current();
          const { key, byteLength } = await store.put(png, "image/png");
          info.pages.set(page, { key, byteLength, mediaType: "image/png", estimatedTokens });
        });
      }
      const content = info.pages.get(page)!;
      await readVerifiedAttachment(root, store, content.key, content.byteLength);
      current();
      return { kind: "image", page, content: { ...content } };
    } catch {
      info.pages.delete(page);
      throw new Error("page-failed");
    }
  }

  async function verify(part: AttachmentPart, receive?: (bytes: Uint8Array, ref: ContentRef) => void) {
    const { info, bytes, current, store, root } = await open(part.source);
    const items = part.representations;
    if (info.text) {
      const [item] = items;
      if (items.length !== 1 || item.kind !== "text" || item.page !== undefined ||
          !same({ ...item.content, estimatedTokens: item.content.estimatedTokens ?? info.text.estimatedTokens }, info.text))
        throw new Error("page-invalid");
      return;
    }
    const pages = pageNumbers(items, info.count);
    const cold = pages.filter((page) => !info.pages.has(page));
    if (cold.length) {
      try {
        await renderPdfPages(bytes, cold, async (page, png, estimatedTokens) => {
          info.pages.set(page, identify(png, "image/png", estimatedTokens));
        });
      } catch { throw new Error("page-failed"); }
    }
    for (const [i, page] of pages.entries()) {
      const expected = info.pages.get(page)!;
      if (!same(items[i]!.content, expected)) throw new Error("page-invalid");
      const image = await readVerifiedAttachment(root, store, expected.key, expected.byteLength)
        .catch(() => { throw new Error("source-missing"); });
      current();
      receive?.(image, expected);
    }
  }

  return {
    count: (source: ContentRef) => serial(() => count(source)),
    render: (source: ContentRef, page: number) => serial(() => render(source, page)),
    verify: (part: AttachmentPart, receive?: (bytes: Uint8Array, ref: ContentRef) => void) => serial(() => verify(part, receive)),
  };
}

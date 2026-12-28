import { decodeText, extractPdfPreview, parseDocumentPreview, storeDocumentPreview, type StorePreview } from "@innocenceharness/attachment-node";
import type { DocumentPreview } from "@innocenceharness/attachment-runtime";
import type { ToolResult } from "@innocenceharness/harness-tools";
import { renderPdfResult } from "./read-pdf";
import type { ReadFileSignature } from "./read-state";

/** 表格中单元格的内嵌换行不改变模型引用的行号。分隔文本则沿用文件自身的行。 */
function* extractLines(preview: DocumentPreview, source?: string): Generator<string> {
  // 分隔文本可能包含数百万空行，按需遍历，避免整份文件 split 后再分页。
  if (source !== undefined) {
    let start = 0;
    while (start < source.length || source.length === 0) {
      const end = source.indexOf("\n", start);
      if (end === -1) {
        yield source.slice(start);
        return;
      }
      yield source.slice(start, end > start && source[end - 1] === "\r" ? end - 1 : end);
      start = end + 1;
    }
    return;
  }
  if (preview.kind === "table") {
    for (const sheet of preview.sheets) {
      yield `[Sheet ${sheet.name}]`;
      for (const [index, row] of sheet.rows.entries()) {
        yield `${index + 1}\t${row.map((cell) => cell.replace(/[\r\n\t]/g, " ")).join("\t")}`;
      }
    }
    return;
  }
  for (const { number, text } of preview.sections) {
    if (preview.kind === "slides") yield `[Slide ${number}]`;
    yield* text.split(/\r?\n/);
  }
}

type RecordRead = (full: boolean) => string | undefined;

function numberedExtract(lines: Iterable<string>, args: Record<string, unknown>, maxLines: number, record?: RecordRead): string {
  const offset = Math.max(1, Math.floor(Number(args.offset) || 1));
  const limit = Math.max(1, Math.min(Math.floor(Number(args.limit) || maxLines), maxLines));
  const output: string[] = [];
  let remaining = 64_000;
  let number = 0;
  let full = offset === 1;
  for (const line of lines) {
    if (++number < offset) continue;
    if (output.length >= limit || (output.length > 0 && line.length > remaining)) {
      full = false;
      output.push(`[Continue reading with offset=${number}.]`);
      break;
    }
    if (line.length > remaining) full = false;
    const value = line.length > remaining ? line.slice(0, remaining) + " [line truncated]" : line;
    output.push(`${number}\t${value}`);
    remaining -= value.length;
  }
  if (!number) return "[No text could be extracted from this document.]";
  if (!output.length) return `[The extract has ${number} lines. The requested offset is out of range.]`;
  const note = record?.(full);
  if (note) output.push(note);
  return output.join("\n");
}

export async function renderDocumentResult(
  input: { bytes: Uint8Array; extension: string },
  args: Record<string, unknown>,
  signature: ReadFileSignature,
  store: StorePreview | undefined,
  maxLines: number,
  record: RecordRead,
): Promise<ToolResult> {
  let preview: DocumentPreview;
  let content: string;
  if (input.extension === ".pdf") {
    const page = typeof args.page === "number" ? args.page : undefined;
    const result = await extractPdfPreview(input.bytes, page, !store && page === undefined);
    preview = result.preview;
    content = renderPdfResult({
      pageCount: result.pageCount, pageNumber: page, text: result.preview.sections[0]?.text,
    }, signature).content;
  } else {
    try {
      preview = await parseDocumentPreview(input.bytes, input.extension);
    } catch {
      return { isError: true, content: "Cannot read this document. Check its format, size and password protection." };
    }
    const delimited = input.extension === ".csv" || input.extension === ".tsv";
    const original = delimited ? decodeText(input.bytes) ?? undefined : undefined;
    content = numberedExtract(extractLines(preview, original), args, maxLines, delimited ? record : undefined);
  }
  if (preview.truncated) content += "\n[The document preview is truncated.]";
  if (!store) return { content };
  try {
    return { content, previewRef: await storeDocumentPreview(preview, store) };
  } catch {
    // 预览缓存失败仍保留已提取的正文，让界面降级为可读文本。
    return { content };
  }
}

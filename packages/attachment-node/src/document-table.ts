import type { DocumentPreview } from "@innocenceharness/attachment-runtime";
import type { WorkBook } from "@e965/xlsx";
import { documentParts } from "./document-archive";
import { decodeText } from "./sniff";

const MAX_SHEETS = 16;
const MAX_ROWS = 500;
const MAX_COLUMNS = 50;
const MAX_CELLS = 12_000;
const MAX_CHARS = 100_000;

/** 只把经过解压上限校验的工作表、样式和共享字符串交给表格解码器。 */
async function workbookBytes(bytes: Buffer): Promise<Buffer> {
  const parts = await documentParts(bytes, /^(?:\[Content_Types\]\.xml|_rels\/\.rels|xl\/(?:_rels\/workbook\.xml\.rels|(?:(?:worksheets|persons)\/)?[^/]+\.xml))$/);
  if (!parts.has("[Content_Types].xml") || !parts.has("xl/workbook.xml")) throw new Error("Missing workbook.");
  const { CFB, utils } = await import("@e965/xlsx");
  const { SaxesParser } = await import("saxes");
  const zip = CFB.utils.cfb_new();
  let linkCells = 0;
  for (const [name, content] of parts) {
    // 部分解码器会在行数限制以外展开超链接范围，预先限制单元格总量。
    if (name.startsWith("xl/worksheets/") && content.includes("hyperlink")) {
      const parser = new SaxesParser();
      parser.on("opentag", ({ name, attributes }) => {
        if (name.split(":").pop() !== "hyperlink" || !attributes.ref) return;
        const { s, e } = utils.decode_range(attributes.ref);
        linkCells += (e.c - s.c + 1) * (e.r - s.r + 1);
        if (linkCells > MAX_CELLS || e.c < s.c || e.r < s.r) throw new Error("Invalid hyperlink range.");
      });
      parser.write(content.toString("utf8")).close();
    }
    CFB.utils.cfb_add(zip, name, content);
  }
  return CFB.write(zip, { type: "buffer", fileType: "zip" });
}

export async function parseTable(bytes: Buffer, extension: string): Promise<DocumentPreview> {
  const { read, set_cptable, utils } = await import("@e965/xlsx");
  const options = {
    dense: true, sheetRows: MAX_ROWS + 1, cellFormula: true, cellHTML: false,
    cellStyles: false, bookVBA: false, sheets: Array.from({ length: MAX_SHEETS }, (_, i) => i),
  };
  let workbook: WorkBook;
  let truncated = false;
  if (extension === ".csv" || extension === ".tsv") {
    const text = decodeText(bytes);
    if (text === null) throw new Error("Invalid table encoding.");
    if (!text) return { kind: "table", sheets: [{ name: "1", rows: [] }], truncated: false };
    const separator = extension === ".csv" ? "," : "\t";
    // 显式指定分隔符，防止首列内容被误识别为其他文件格式，保留前导零和公式原文。
    const sample = text.slice(0, MAX_CHARS * 2);
    truncated = sample.length < text.length;
    workbook = read(`sep=${separator}\n${sample}`, { ...options, type: "string", raw: true, FS: separator });
  } else {
    if (extension === ".xls") set_cptable(await import("@e965/xlsx/dist/cpexcel.full"));
    const data = extension === ".xlsx" ? await workbookBytes(bytes) : bytes;
    workbook = read(data, { ...options, type: "buffer" });
  }

  if (!workbook.SheetNames?.length) throw new Error("No worksheets found.");
  const names = workbook.SheetNames.slice(0, MAX_SHEETS);
  truncated ||= names.length < workbook.SheetNames.length;
  let cellsLeft = MAX_CELLS;
  let charsLeft = MAX_CHARS;
  const sheets = names.map((name, index) => {
    if (!name || name.length > 255) throw new Error("Invalid worksheet name.");
    const sheet = workbook.Sheets[name];
    if (!sheet) throw new Error("Missing worksheet.");
    if (!sheet["!ref"]) return { name, rows: [] };
    // 从 A1 开始保留空白列、行的实际位置，按剩余表数预留预算。
    const { e } = utils.decode_range(sheet["!ref"]);
    const columns = Math.min(e.c + 1, MAX_COLUMNS);
    const count = Math.min(e.r + 1, MAX_ROWS, Math.floor(cellsLeft / (names.length - index) / columns));
    if (columns <= 0 || count <= 0) throw new Error("Invalid worksheet range.");
    truncated ||= count < e.r + 1 || columns < e.c + 1 || !!sheet["!fullref"];
    const rows = utils.sheet_to_json<string[]>(sheet, {
      header: 1, raw: false, defval: "", blankrows: true,
      range: { s: { r: 0, c: 0 }, e: { r: count - 1, c: columns - 1 } },
    });
    cellsLeft -= count * columns;
    let budget = Math.floor(charsLeft / (names.length - index));
    for (const [r, row] of rows.entries()) {
      for (let i = 0; i < row.length; i++) {
        // 优先显示文件中缓存的结果，无缓存时保留公式原文，预览不求值。
        const cell = sheet["!data"]?.[r]?.[i];
        const value = cell?.f && cell.v == null ? `=${cell.f}` : String(row[i] ?? "");
        if (value.length > budget) truncated = true;
        row[i] = value.slice(0, budget);
        budget -= row[i].length;
        charsLeft -= row[i].length;
      }
    }
    return { name, rows };
  });
  return { kind: "table", sheets, truncated };
}

import { describe, expect, it } from "vitest";
import { CFB, utils, write } from "@e965/xlsx";
import { MAX_ATTACHMENT_BYTES } from "@innocenceharness/attachment-runtime";
import { isDocumentExtension, parseDocumentPreview } from "../src";

/** 最小包结构夹具，正文、批注等部件分开写入。 */
function archive(entries: Record<string, string>): Buffer {
  const zip = CFB.utils.cfb_new();
  for (const [name, text] of Object.entries(entries)) CFB.utils.cfb_add(zip, name, Buffer.from(text));
  return CFB.write(zip, { type: "buffer", fileType: "zip", compression: true });
}

function document(text: string): Buffer {
  return archive({
    "word/document.xml": `<w:document xmlns:w="urn:document"><w:body>${text}</w:body></w:document>`,
    "word/comments.xml": "<w:t>private comment</w:t>",
  });
}

/** 旧格式的最小复合文档，正文为单段 UTF-16 字符流，片段表指向第 1024 字节。 */
function legacyDocument(text: string, flags = 0): Buffer {
  const body = Buffer.alloc(4096);
  body.writeUInt16LE(0xa5ec, 0);
  body.writeUInt16LE(0xc1, 2);
  body.writeUInt16LE(flags, 10);
  body.writeUInt32LE(1024, 24);
  body.writeUInt32LE(text.length, 76);
  body.write(text, 1024, "utf16le");
  const table = Buffer.alloc(4096);
  table.writeUInt8(2, 0);
  table.writeUInt32LE(16, 1);
  table.writeUInt32LE(text.length, 9);
  table.writeUInt32LE(1024, 15);
  const file = CFB.utils.cfb_new();
  CFB.utils.cfb_add(file, "WordDocument", body);
  CFB.utils.cfb_add(file, "0Table", table);
  return CFB.write(file, { type: "buffer", fileType: "cfb" });
}

describe("document previews", () => {
  it("recognizes supported extensions only", () => {
    for (const ext of [".DOC", ".docx", ".pptx", ".xls", ".xlsx", ".csv", ".tsv"]) {
      expect(isDocumentExtension(ext)).toBe(true);
    }
    for (const ext of [".txt", ".zip", ".exe", ".pdf", "report.xls.exe"]) expect(isDocumentExtension(ext)).toBe(false);
  });

  it("preserves paragraph order, joined runs, line breaks and table cells without field instructions", async () => {
    const data = document([
      "<w:p><w:r><w:t>会议</w:t></w:r><w:r><w:t>记录 &amp; 结论</w:t></w:r></w:p>",
      "<w:p><w:r><w:instrText>secret</w:instrText><w:t>first</w:t><w:br/><w:t>second</w:t></w:r></w:p>",
      "<w:tbl><w:tr><w:tc><w:p><w:r><w:t>张三</w:t></w:r></w:p></w:tc>",
      "<w:tc><w:p><w:r><w:t>20</w:t></w:r></w:p></w:tc></w:tr></w:tbl>",
    ].join(""));
    expect(await parseDocumentPreview(data, ".DOCX")).toEqual({
      kind: "document", truncated: false,
      sections: [{ number: 1, text: "会议记录 & 结论" }, { number: 2, text: "first\nsecond" }, { number: 3, text: "张三\t20" }],
    });
  });

  it("reads legacy document paragraphs and refuses protected streams", async () => {
    expect(await parseDocumentPreview(legacyDocument("报告\r旧文档\r"), ".doc")).toEqual({
      kind: "document", truncated: false, sections: [{ number: 1, text: "报告" }, { number: 2, text: "旧文档" }],
    });
    await expect(parseDocumentPreview(legacyDocument("private", 0x100), ".doc")).rejects.toThrow();
  });

  it("extracts slide text in presentation order and keeps blank slides numbered", async () => {
    const data = archive({
      "ppt/presentation.xml": '<p:presentation><p:sldIdLst><p:sldId r:id="b"/><p:sldId r:id="a"/></p:sldIdLst></p:presentation>',
      "ppt/_rels/presentation.xml.rels": '<Relationships><Relationship Id="a" Target="slides/slide1.xml"/><Relationship Id="b" Target="slides/slide2.xml"/></Relationships>',
      "ppt/slides/slide1.xml": "<p:sld/>",
      "ppt/slides/slide2.xml": "<p:sld><a:p><a:r><a:t>标题</a:t></a:r></a:p><a:p><a:r><a:t>内容</a:t></a:r></a:p></p:sld>",
      "ppt/notesSlides/notesSlide1.xml": "<a:t>notes</a:t>",
    });
    expect(await parseDocumentPreview(data, ".pptx")).toEqual({
      kind: "slides", truncated: false, sections: [{ number: 1, text: "标题\n内容" }, { number: 2, text: "" }],
    });
  });

  it.each(["xls", "xlsx"] as const)("preserves named sheets, blanks and formatted values in %s", async (bookType) => {
    const book = utils.book_new();
    const sheet = utils.aoa_to_sheet([["名称", "空", "数量"], ["样品", null, 12.5]]);
    sheet.C2.z = "0.00";
    utils.book_append_sheet(book, sheet, "明细");
    utils.book_append_sheet(book, utils.aoa_to_sheet([["总计", 12.5]]), "汇总");
    const bytes = write(book, { type: "buffer", bookType });
    expect(await parseDocumentPreview(bytes, `.${bookType}`)).toEqual({
      kind: "table", truncated: false, sheets: [
        { name: "明细", rows: [["名称", "空", "数量"], ["样品", "", "12.50"]] },
        { name: "汇总", rows: [["总计", "12.5"]] },
      ],
    });
  });

  it.each([[".csv", ","], [".tsv", "\t"]])("preserves quoted multiline fields and plain values in %s", async (ext, separator) => {
    const data = Buffer.from(`\ufeffID${separator}说明${separator}尾列\r\n0012${separator}"a${separator}b\nc"${separator}=SUM(1)\r\n`);
    const preview = await parseDocumentPreview(data, ext);
    expect(preview).toMatchObject({
      kind: "table", truncated: false, sheets: [{ rows: [["ID", "说明", "尾列"], ["0012", `a${separator}b\nc`, "=SUM(1)"]] }],
    });
  });

  it("keeps uncached formulas as plain text while preferring existing cached results", async () => {
    const book = utils.book_new();
    const sheet = utils.aoa_to_sheet([[2, 3, 4]]);
    sheet.B1 = { t: "n", f: "A1+1", v: 3 };
    sheet.C1 = { t: "n", f: "A1+2" };
    utils.book_append_sheet(book, sheet, "Values");
    const bytes = write(book, { type: "buffer", bookType: "xlsx" });
    expect(await parseDocumentPreview(bytes, ".xlsx")).toMatchObject({
      sheets: [{ rows: [["2", "3", "=A1+2"]] }],
    });
  });

  it("marks long documents and oversized table previews as partial", async () => {
    const prose = await parseDocumentPreview(document(`<w:p><w:t>${"a".repeat(120_000)}</w:t></w:p>`), ".docx");
    expect(prose.truncated).toBe(true);
    if (prose.kind === "document") expect(prose.sections[0]!.text.length).toBeLessThanOrEqual(100_000);
    const table = await parseDocumentPreview(Buffer.from(("x,".repeat(60) + "x\n").repeat(600)), ".csv");
    expect(table.truncated).toBe(true);
    if (table.kind === "table") expect(table.sheets[0]!.rows.flat().length).toBeLessThanOrEqual(12_000);
  });

  it("keeps a sparse workbook inside the preview bounds", async () => {
    const book = utils.book_new();
    const sheet = utils.aoa_to_sheet([["visible"]]);
    utils.book_append_sheet(book, sheet, "Sparse");
    const zip = CFB.read(write(book, { type: "buffer", bookType: "xlsx" }), { type: "buffer" });
    const entry = CFB.find(zip, "sheet1.xml");
    entry.content = Buffer.from(Buffer.from(entry.content).toString().replace('ref="A1"', 'ref="A1:XFD1048576"'));
    entry.size = entry.content.length;
    const data = CFB.write(zip, { type: "buffer", fileType: "zip" });
    expect(await parseDocumentPreview(data, ".xlsx")).toMatchObject({ kind: "table", truncated: true });
  });

  it("rejects untrusted, oversized and mismatched inputs without exposing source contents", async () => {
    for (const ext of [".doc", ".docx", ".xls", ".xlsx", ".pptx", ".unknown"]) {
      await expect(parseDocumentPreview(Buffer.from("not a document"), ext)).rejects.toThrow();
    }
    await expect(parseDocumentPreview(new Uint8Array(MAX_ATTACHMENT_BYTES + 1), ".csv")).rejects.toThrow(/25 MiB/);
    await expect(parseDocumentPreview(document("<w:p/>"), ".xlsx")).rejects.toThrow();
    const invalid = archive({ "word/document.xml": "<!DOCTYPE root><root/>" });
    await expect(parseDocumentPreview(invalid, ".docx")).rejects.toThrow();
    const mismatched = archive({ "word/document.xml": "<other/>" });
    await expect(parseDocumentPreview(mismatched, ".docx")).rejects.toThrow();
  });
});

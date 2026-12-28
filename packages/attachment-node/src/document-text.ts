import { SaxesParser } from "saxes";
import type { DocumentPreview } from "@innocenceharness/attachment-runtime";
import { documentParts } from "./document-archive";

const MAX_SLIDES = 200;
const MAX_PARAGRAPHS = 2000;
const MAX_CHARS = 100_000;

/** 仅提取正文文字，跳过格式、域指令、批注等非显示内容。表格各行按制表符分格。 */
function paragraphs(xml: Buffer, root: "document" | "sld", maxChars: number): { lines: string[]; truncated: boolean } {
  const lines: string[] = [];
  let line = "";
  let inCell = false;
  let inText = false;
  let rootSeen = false;
  let remaining = maxChars;
  let truncated = false;
  const append = (text: string) => {
    if (text.length > remaining || lines.length >= MAX_PARAGRAPHS) truncated = true;
    if (remaining > 0 && lines.length < MAX_PARAGRAPHS) {
      const part = text.slice(0, remaining);
      line += part;
      remaining -= part.length;
    }
  };
  const flush = () => {
    if (line.trim()) lines.push(line.trimEnd());
    line = "";
  };
  const parser = new SaxesParser();
  parser.on("opentag", ({ name }) => {
    const local = name.split(":").pop();
    if (!rootSeen && local !== root) throw new Error("Unexpected document root.");
    rootSeen = true;
    switch (local) {
      case "tc": inCell = true; break;
      case "t": inText = true; break;
      case "tab": append("\t"); break;
      case "br":
      case "cr": append("\n"); break;
    }
  });
  const text = (value: string) => { if (inText) append(value); };
  parser.on("text", text);
  parser.on("cdata", text);
  parser.on("closetag", ({ name }) => {
    switch (name.split(":").pop()) {
      case "t": inText = false; break;
      case "tc": inCell = false; append("\t"); break;
      case "p": if (!inCell) flush(); break;
      case "tr": flush(); break;
    }
  });
  parser.write(new TextDecoder("utf-8", { fatal: true }).decode(xml)).close();
  flush();
  return { lines, truncated };
}

/** 关系表决定真实播放次序。仅接受包内幻灯片部件，绝不解析外部资源。 */
function slidePaths(parts: Map<string, Buffer>): string[] {
  const presentation = parts.get("ppt/presentation.xml");
  const relations = parts.get("ppt/_rels/presentation.xml.rels");
  if (presentation && relations) {
    const targets = new Map<string, string>();
    const relParser = new SaxesParser();
    relParser.on("opentag", ({ name, attributes }) => {
      if (name.split(":").pop() !== "Relationship" || attributes.TargetMode === "External") return;
      const target = attributes.Target?.replace(/^\/?ppt\//, "");
      if (target && /^slides\/slide\d+\.xml$/.test(target)) targets.set(attributes.Id, `ppt/${target}`);
    });
    relParser.write(relations.toString("utf8")).close();
    const paths: string[] = [];
    const orderParser = new SaxesParser();
    orderParser.on("opentag", ({ name, attributes }) => {
      if (name.split(":").pop() !== "sldId") return;
      const path = targets.get(attributes["r:id"]);
      if (!path || !parts.has(path)) throw new Error("Missing slide.");
      paths.push(path);
    });
    orderParser.write(presentation.toString("utf8")).close();
    return paths;
  }
  // 精简导出包可能只有编号部件。
  return [...parts.keys()].filter((path) => path.startsWith("ppt/slides/")).sort((a, b) => a.localeCompare(b, "en", { numeric: true }));
}

export async function parseTextDocument(bytes: Buffer, extension: string): Promise<DocumentPreview> {
  if (extension === ".pptx") {
    const parts = await documentParts(bytes, /^ppt\/(?:presentation\.xml|_rels\/presentation\.xml\.rels|slides\/slide\d+\.xml)$/);
    const paths = slidePaths(parts);
    if (!paths.length) throw new Error("No slides found.");
    const sections: { number: number; text: string }[] = [];
    let remaining = MAX_CHARS;
    let truncated = paths.length > MAX_SLIDES;
    for (const path of paths.slice(0, MAX_SLIDES)) {
      const slide = paragraphs(parts.get(path)!, "sld", remaining);
      const body = slide.lines.join("\n");
      truncated ||= slide.truncated || body.length > remaining;
      sections.push({ number: sections.length + 1, text: body.slice(0, remaining) });
      remaining -= body.length;
      if (remaining <= 0) break;
    }
    return { kind: "slides", sections, truncated: truncated || sections.length < paths.length };
  }

  let lines: string[];
  let truncated: boolean;
  if (extension === ".doc") {
    // 旧格式的正文流头部标记加密状态。提取器本身不会拒绝所有受保护文件。
    const { CFB } = await import("@e965/xlsx");
    const compound = CFB.read(bytes, { type: "buffer" });
    const stream = CFB.find(compound, "WordDocument")?.content as Uint8Array | undefined;
    if (!stream || stream.length < 12 || (stream[11] & 1)) throw new Error("Invalid or encrypted document.");
    const { default: Extractor } = await import("word-extractor");
    const body = (await new Extractor().extract(bytes)).getBody();
    lines = body.slice(0, MAX_CHARS).split(/\r\n?|\n/).filter((line) => line.trim());
    truncated = body.length > MAX_CHARS || lines.length > MAX_PARAGRAPHS;
  } else {
    const parts = await documentParts(bytes, /^word\/document\.xml$/);
    const main = parts.get("word/document.xml");
    if (!main) throw new Error("Missing document body.");
    ({ lines, truncated } = paragraphs(main, "document", MAX_CHARS));
  }
  const sections = lines.slice(0, MAX_PARAGRAPHS).map((text, index) => ({ number: index + 1, text }));
  return { kind: "document", sections, truncated };
}

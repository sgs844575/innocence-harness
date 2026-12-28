import fs from "node:fs/promises";
import { MAX_ATTACHMENT_BYTES, MAX_IMAGE_EDGE } from "@innocenceharness/attachment-runtime";
import { resolveWithin, requireString, workspaceScope } from "./paths";
import {
  readContextKey,
  renderReadStateNote,
  type ReadFileRegistry,
  type ReadFileSignature,
} from "./read-state";
import { readInput, renderImageResult } from "./read-media";
import { renderDocumentResult } from "./read-document";
import type { FsPluginConfig } from "./config";
import type { Tool, ToolContext, ToolResult } from "@innocenceharness/harness-tools";

const MAX_LINES = 2000;
/** 大文件提示阈值：总行数超过两页上限且从第 1 行起读取时附分块建议。 */
const LARGE_FILE_LINES = 2 * MAX_LINES;

/**
 * Creates the Read tool bound to one session's read-file registry (M2). The
 * registry is session state (created per FsPlugin.apply), so direct unit
 * callers construct their own; the tool itself stays a plain object.
 */
export function createReadTool(registry: ReadFileRegistry, config: FsPluginConfig = {}): Tool {
  return {
    name: "Read",
    description:
      "Read a workspace file. Inspect PNG, JPEG, WebP and GIF images directly (first frame for GIF). " +
      `Images up to ${MAX_ATTACHMENT_BYTES / 1024 / 1024} MiB are scaled to fit within ${MAX_IMAGE_EDGE} pixels per side. ` +
      "Read text from DOC, DOCX and PPTX, or rows from XLS, XLSX, CSV and TSV. Large document previews may be truncated. " +
      `Text includes line numbers. Use offset and limit to page through up to ${MAX_LINES} lines at a time. ` +
      "Cite code as path:line. For a PDF, omit page to get its page count or specify a page to extract text.",
    readOnly: true,
    sideEffect: "none",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "Relative or absolute path within the workspace." },
        offset: { type: "integer", description: "First line to read, starting at 1 (text or document extract)." },
        limit: { type: "integer", description: "Number of lines to read (text or document extract)." },
        page: { type: "integer", description: "Page to extract, starting at 1 (PDF only)." },
      },
      required: ["path"],
    },
    async validateArgs(args) {
      requireString(args, "path");
      if (args.page !== undefined && (typeof args.page !== "number" || !Number.isInteger(args.page) || args.page < 1)) {
        throw new Error("page 必须是 ≥1 的整数（PDF 页码）");
      }
    },
    permissionResource(args, ctx: ToolContext) {
      return {
        action: "read",
        kind: "path",
        scope: workspaceScope(ctx.workspaceRoot, requireString(args, "path")),
      };
    },
    async execute(args, ctx: ToolContext) {
      const requested = resolveWithin(ctx.workspaceRoot, requireString(args, "path"));
      // 链接和目录联接可能指向根外。实际打开和解码前再次约束最终目标。
      const [root, resolved] = await Promise.all([fs.realpath(ctx.workspaceRoot), fs.realpath(requested)]);
      const target = resolveWithin(root, resolved);
      const stat = await fs.stat(target);
      if (stat.isDirectory()) throw new Error(`是目录不是文件：${target}`);
      const signature: ReadFileSignature = { mtimeMs: stat.mtimeMs, size: stat.size };
      const input = await readInput(target, stat.size, ctx.signal);
      if (input.kind === "error") return { isError: true, content: input.reason };
      if (input.kind === "image") return renderImageResult(input, config.storePreview);
      const record = (full: boolean) => {
        const previous = registry.record(requested, signature, full, readContextKey(ctx.scope));
        return previous && renderReadStateNote(previous, signature);
      };
      if (input.kind === "document") {
        return renderDocumentResult(input, args, signature, config.storePreview, MAX_LINES, record);
      }
      const raw = input.text;
      // 登记本次读取并按需附“重复读取/磁盘变更”注记；越界早退不登记（什么都没读到）。
      const finalize = (body: string, notes: string[], full: boolean): ToolResult => {
        const note = record(full);
        const all = note === undefined ? notes : [...notes, note];
        return { content: all.length > 0 ? `${body}\n${all.join("\n")}` : body };
      };
      // 空文件（0 字节）单独注记：区别于 offset 越界，并引导用写入工具建立内容。
      if (raw.length === 0) {
        return finalize("[空文件：文件存在但内容为空（0 字节），可能是占位或异常产物；需要内容时请用写入工具建立]", [], true);
      }
      const allLines = raw.split("\n");
      const offset = Math.max(1, Number(args.offset) || 1);
      const limit = Math.min(Number(args.limit) || MAX_LINES, MAX_LINES);
      // offset 超出末行时 slice 为空，必须显式说明，不能误报为空文件。
      if (offset > allLines.length) {
        return {
          content:
            `[起始行越界：文件共 ${allLines.length} 行，offset=${offset} 已超出末行，` +
            "无需继续读取；这不是空文件]",
        };
      }
      const slice = allLines.slice(offset - 1, offset - 1 + limit);
      const body = slice.map((line, i) => `${offset + i}\t${line}`).join("\n");
      const notes: string[] = [];
      if (offset - 1 + limit < allLines.length) {
        notes.push(
          `[已截断：共 ${allLines.length} 行，本次 limit=${limit} 生效；` +
            `请用 offset=${offset + limit} 顺序续读，勿重读全文或来回跳页]`,
        );
      }
      if (offset === 1 && allLines.length > LARGE_FILE_LINES) {
        notes.push("[大文件提示：如需完整内容请分块顺序读取，引用格式保持 文件路径:行号]");
      }
      // 尾随换行会在 split 后留下一个幻影空元素：完整覆盖判定按逻辑行数算，
      // 否则"恰好 limit 行 + 尾随换行"的整读会被误标为部分读取。
      const logicalLines = allLines[allLines.length - 1] === "" ? allLines.length - 1 : allLines.length;
      const full = offset === 1 && offset - 1 + limit >= logicalLines;
      return finalize(body, notes, full);
    },
  };
}

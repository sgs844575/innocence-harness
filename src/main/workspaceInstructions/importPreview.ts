import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { InstructionInspection } from "@innocenceharness/plugin-instructions/inspection";
import type { InstructionImportPreview, InstructionLine } from "../../shared/workspaceInstructionsIpc";
import type { InstructionImportTarget } from "./importContract";
import { captureDecisions } from "./importDecisions";
import { check, type Destination, type PlainFile } from "./importSafety";

export interface AppendData {
  decisionsCurrent(): boolean;
  original: InstructionInspection;
  projected: InstructionInspection;
  dest: Destination;
  source: string;
  input: PlainFile;
  output: Buffer;
}

export function matches(a: InstructionInspection, b: InstructionInspection) {
  return !!a.revision && a.revision === b.revision && a.envelope === b.envelope && isDeepStrictEqual(a.report, b.report);
}

function lines(text: string, context: boolean) {
  const rows: InstructionLine[] = [];
  let prior = 0;
  for (const match of text.matchAll(/([^\r\n]*)(\r\n|\r|\n|$)/gu)) {
    if (!match[0]) break;
    const [, body, end] = match;
    if (context && rows.length === 2) { rows.shift(); prior++; }
    check(rows.length < 4096, "incomplete");
    rows.push({ text: body, ending: end === "\r\n" ? "CRLF" : end === "\r" ? "CR" : end === "\n" ? "LF" : "none" });
  }
  return { rows, prior };
}

export function project(target: InstructionImportTarget, dest: Destination, output: Buffer) {
  return target.inspect(dest.root, {
    overrideStart: { fileName: dest.name, content: output }, signal: target.signal,
  });
}

/** 按原始字节拼接，保留两端的编码标记、空白和换行。分隔符也计入实际新增内容。 */
export async function previewAppend(
  target: InstructionImportTarget, dest: Destination, source: string, input: PlainFile,
): Promise<{ data: AppendData; preview: Omit<InstructionImportPreview, "ticket"> }> {
  const old = dest.file?.bytes ?? Buffer.alloc(0);
  const text = old.toString("utf8");
  const separator = !text || /[\r\n]$/.test(text) ? "" : text.match(/\r\n|\n|\r/)?.[0] ?? "\n";
  const delta = separator + input.bytes.toString("utf8");
  const context = lines(text, true);
  const additions = lines(delta, false).rows;
  const output = Buffer.concat([old, Buffer.from(separator), input.bytes]);
  const original = target.snapshot;
  const projected = await project(target, dest, output);
  const before = original.report;
  const after = projected.report;
  const first = after.layers[0];
  check(after.root === before.root && after.boundary === before.boundary && after.limit === before.limit &&
    after.layers.length === before.layers.length && first?.fileName === dest.name && first.directory === dest.root &&
    first.bytes === output.length && (first.state === "included" || first.state === "truncated"), "targetChanged");
  const lost: string[] = [];
  for (let i = 1; i < before.layers.length; i++) {
    const prev = before.layers[i], next = after.layers[i];
    check(prev.directory === next.directory && prev.fileName === next.fileName && prev.bytes === next.bytes &&
      isDeepStrictEqual(prev.candidates, next.candidates), "targetChanged");
    if (prev.fileName && prev.used && !next.used) lost.push(path.join(prev.directory, prev.fileName));
  }
  const addedBytes = output.length - old.length;
  const includedBytes = first.used - before.layers[0].used;
  check(includedBytes >= 0 && includedBytes <= addedBytes && first.bytes >= first.used &&
    after.used <= after.limit && after.layers.reduce((sum, level) => sum + level.used, 0) === after.used, "targetChanged");
  const decisionsCurrent = await captureDecisions(before);
  return {
    data: { original, projected, dest, source, input, output, decisionsCurrent },
    preview: {
      source, destination: path.join(dest.root, dest.name), operation: dest.file ? "append" : "create",
      priorLines: context.prior, context: context.rows, additions, addedBytes, includedBytes,
      before: before.used, after: after.used, limit: after.limit, truncated: first.bytes - first.used, lost,
    },
  };
}

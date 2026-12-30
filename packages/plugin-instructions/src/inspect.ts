import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import {
  INSTRUCTION_FILE_CANDIDATES, INSTRUCTION_MAX_BYTES, copyOverride, inspectCandidates, type InstructionFile,
} from "./candidates";
import type {
  InspectInstructions, InstructionInspection, InstructionLayer, InstructionReport,
} from "./inspection";
import { locate, unchanged } from "./locations";

function prefix(content: string, maxBytes: number): string {
  const bytes = Buffer.from(content, "utf8");
  if (bytes.length <= maxBytes) return content;
  // 流式解码只返回完整码点。保留 BOM、换行和空白在原文件中占用的字节。
  return new TextDecoder("utf-8", { ignoreBOM: true }).decode(bytes.subarray(0, maxBytes), { stream: true });
}

export function capInstructionContent(content: string, maxBytes = INSTRUCTION_MAX_BYTES): string {
  if (Buffer.byteLength(content, "utf8") <= maxBytes) return content;
  return `${prefix(content, maxBytes)}\n\n[Truncated: this file exceeds the ${maxBytes}-byte injection budget; read the rest with the Read tool when needed.]`;
}

export function buildInstructionEnvelope(fileName: string, content: string): string {
  return [
    "<system-reminder>",
    `Workspace instructions loaded from ${fileName} at the start of this session:`,
    "",
    content,
    "",
    "</system-reminder>",
  ].join("\n");
}

/** 原有单层入口仍按候选顺序返回首次匹配的名字，忽略同文件的大小写别名。 */
export async function readInstructionFile(root: string): Promise<InstructionFile | null> {
  const { locations } = await locate(root, undefined, true);
  if (!locations[0]) return null;
  const { selected, ignored } = await inspectCandidates(locations[0]);
  return selected ? { fileName: selected.name, content: selected.content, ignored } : null;
}

function revision(report: InstructionReport, evidence: unknown[]) {
  return createHash("sha256").update(JSON.stringify([report, evidence])).digest("hex");
}

function blocked(root: string, reason: "unsafe" | "denied") {
  const report: InstructionReport = {
    root, boundary: "restricted", used: 0, limit: INSTRUCTION_MAX_BYTES,
    layers: root ? [{
      directory: root, state: "blocked", bytes: 0, used: 0,
      candidates: INSTRUCTION_FILE_CANDIDATES.map((name) => ({ name, reason })),
    }] : [],
  };
  return { inspection: { report, revision: revision(report, []) }, notices: [] };
}

function place(depth: number) {
  if (!depth) return "at the workspace root";
  return `${depth} ${depth === 1 ? "level" : "levels"} above the workspace root`;
}

export async function inspect(
  input: string, { overrideStart, signal, startOnly, worktreeRoot }: Parameters<InspectInstructions>[1] = {},
): Promise<{ inspection: InstructionInspection; notices: string[] }> {
  signal?.throwIfAborted();
  const override = overrideStart && copyOverride(overrideStart);
  const scope = await locate(input, signal, startOnly, worktreeRoot);
  signal?.throwIfAborted();
  if (scope.blocked) return blocked(scope.root, scope.blocked);
  const report: InstructionReport = {
    root: scope.root, boundary: scope.boundary, layers: [], used: 0, limit: INSTRUCTION_MAX_BYTES,
  };
  const evidence: unknown[] = [scope];
  const sections: string[] = [];
  const notices: string[] = [];
  let first: string | undefined;
  for (const [depth, location] of scope.locations.entries()) {
    signal?.throwIfAborted();
    if (!await unchanged(location)) return blocked(scope.root, "unsafe");
    const result = await inspectCandidates(location, depth === 0 ? override : undefined, signal);
    const { selected, candidates } = result;
    evidence.push(result.evidence);
    const layer: InstructionLayer = {
      directory: location.directory, candidates, bytes: selected?.bytes ?? 0, used: 0,
      state: candidates.some((item) => ["unsafe", "denied", "notFile", "binary"].includes(item.reason))
        ? "blocked" : "empty",
    };
    report.layers.push(layer);
    if (!selected) continue;
    layer.fileName = selected.actual ?? selected.name;
    const remaining = report.limit - report.used;
    if (depth > 0 && selected.bytes > remaining) {
      layer.state = "skipped";
      sections.push(`[Skipped ${layer.fileName} ${place(depth)} because the complete file exceeds the remaining instruction budget.]`);
      continue;
    }
    first ??= selected.name;
    layer.state = selected.bytes > remaining ? "truncated" : "included";
    const text = prefix(selected.content, remaining);
    layer.used = Buffer.byteLength(text, "utf8");
    report.used += layer.used;
    const body = layer.state === "truncated" ? capInstructionContent(selected.content, remaining) : text;
    sections.push(`Instructions from ${layer.fileName} ${place(depth)}\n${body}`);
    for (const other of result.ignored) {
      notices.push(`Note: ${other} also exists ${place(depth)} but is not loaded; only ${selected.name} is used as workspace instructions. Do not read or follow the other file unless the user asks.`);
    }
  }
  signal?.throwIfAborted();
  const finalScope = await locate(input, signal, startOnly, worktreeRoot);
  signal?.throwIfAborted();
  if (!isDeepStrictEqual(scope, finalScope)) return blocked(scope.root, "unsafe");
  const inspection: InstructionInspection = { report, revision: revision(report, evidence) };
  if (first) {
    inspection.envelope = buildInstructionEnvelope(first, [
      "The user's explicit instructions take precedence. When workspace instructions conflict, follow the rules from the closer directory.",
      ...sections,
    ].join("\n\n"));
  }
  return { inspection, notices };
}

/** 预览和实际首次注入走同一份判断。并存提示属于消息的独立文本片段。 */
export const inspectInstructions: InspectInstructions = async (root, options) => (await inspect(root, options)).inspection;

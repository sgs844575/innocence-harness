import { createHash } from "node:crypto";
import path from "node:path";
import type { DecodedMessage, DecodedTranscript, RuntimeOptions } from "@innocenceharness/harness-electron";
import type { InstructionLayer, InstructionReceipt, InstructionReport } from "@innocenceharness/plugin-instructions/inspection";
import type { InstructionRootKind, InstructionSessionRef, InstructionView } from "../../shared/workspaceInstructionsIpc";

const type = "workspace-instructions-v1";
const candidates = ["AGENTS.md", "agents.md", "AGENT.md", "agent.md"];
const reasons = new Set(["selected", "lower", "alias", "blank", "notFile", "denied", "unsafe", "missing", "binary"]);
const count = (n: number) => Number.isSafeInteger(n) && n >= 0;
const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

export interface InstructionRoute extends InstructionSessionRef {
  taskId: string;
  routeId: string;
}
interface Source extends InstructionRoute {
  turnId: string;
  rootKind: InstructionRootKind;
  report: InstructionReport;
  textHash: string;
}
interface Evidence extends Source {
  type: typeof type;
  index: number;
  layers: string[];
  seal: string;
}

function matches(route: InstructionRoute, mark: Source) {
  return route.sessionId === mark.sessionId && route.createdAt === mark.createdAt &&
    route.routeId === mark.routeId && route.taskId === mark.taskId;
}

/** 每一层独立核对，旧记录残缺时只展示有完整依据的前缀。 */
function seal(mark: Omit<Evidence, "seal">) {
  return digest([mark.type, mark.sessionId, mark.createdAt, mark.routeId, mark.taskId, mark.turnId,
    mark.index, mark.textHash, mark.rootKind, mark.report.root, mark.report.boundary,
    mark.report.used, mark.report.limit, mark.layers]);
}

export function createInstructionEvidence() {
  const receipts = new WeakMap<object, Source>();
  const record: NonNullable<RuntimeOptions["inputRecord"]> = {
    type,
    receipt(turn, message) {
      if (message.role !== "user") return;
      const matches = message.parts.filter(part => receipts.has(part));
      if (matches.length !== 1) return;
      const part = matches[0];
      const source = receipts.get(part)!;
      if (part.type !== "text" || digest(part.text) !== source.textHash ||
          turn.sessionId !== source.sessionId || turn.routeId !== source.routeId ||
          turn.taskId !== source.taskId || turn.turnId !== source.turnId) return;
      const mark = { ...source, type, index: message.parts.indexOf(part), layers: source.report.layers.map(digest) } as const;
      return { ...mark, seal: seal(mark) };
    },
  };
  return {
    record,
    capture(route: InstructionRoute, root: string, rootKind: InstructionRootKind,
      current: () => string | undefined): InstructionReceipt {
      return (part, report) => {
        const turnId = current();
        if (!turnId || report.root !== path.resolve(root) || part.type !== "text" || !part.text) return;
        receipts.set(part, {
          sessionId: route.sessionId, createdAt: route.createdAt, taskId: route.taskId, routeId: route.routeId,
          rootKind, turnId, report: structuredClone(report), textHash: digest(part.text),
        });
      };
    },
  };
}

function checkedLayer(layer: InstructionLayer, folder: string, depth: number, remaining: number): InstructionLayer | undefined {
  if (!layer || layer.directory !== folder || !Array.isArray(layer.candidates) ||
      layer.candidates.length !== candidates.length || !count(layer.bytes) || !count(layer.used)) return;
  const items: InstructionLayer["candidates"] = [];
  let selected: string | undefined;
  for (const [i, item] of layer.candidates.entries()) {
    if (item?.name !== candidates[i] || !reasons.has(item.reason) || (item.bytes !== undefined && !count(item.bytes))) return;
    if (item.reason === "selected") {
      if (selected || (item.bytes !== undefined && item.bytes !== layer.bytes)) return;
      selected = item.name;
    }
    if (item.reason === "lower" && !selected) return;
    items.push({ name: item.name, reason: item.reason, ...(item.bytes !== undefined && { bytes: item.bytes }) });
  }
  const { fileName, state, bytes, used } = layer;
  if (used > remaining || used > bytes) return;
  if (selected) {
    if (!fileName || !/^agents?\.md$/i.test(fileName) || selected.toLowerCase() !== fileName.toLowerCase() || !bytes) return;
    if (bytes <= remaining) {
      if (state !== "included" || used !== bytes) return;
    } else if (depth) {
      if (state !== "skipped" || used) return;
    } else if (state !== "truncated" || remaining - used > 3) return;
  } else if (fileName !== undefined || (state !== "empty" && state !== "blocked") || used || bytes) return;
  return { directory: folder, candidates: items, ...(fileName && { fileName }), state, bytes, used };
}

function inspectEvidence(message: DecodedMessage, turnId: string, route: InstructionRoute): InstructionView | undefined {
  const annotations = message.preservedParts?.filter(p => p.type === type);
  if (annotations?.length !== 1) return;
  const mark = annotations[0] as unknown as Evidence;
  const { rootKind, report } = mark;
  if (!matches(route, mark) || !turnId || mark.turnId !== turnId || !count(mark.index) ||
      !["task", "bound", "configured", "temporary"].includes(rootKind) ||
      !report || typeof report.root !== "string" || !path.isAbsolute(report.root) || report.root.includes("\0") ||
      !["repo", "worktree", "solo", "restricted"].includes(report.boundary) || report.limit !== 102400 ||
      !count(report.used) || report.used > report.limit || !Array.isArray(report.layers) ||
      !Array.isArray(mark.layers) || !mark.layers.length || mark.layers.length > report.root.length + 1 ||
      report.layers.length > mark.layers.length || mark.seal !== seal(mark)) return;
  const part = message.parts[mark.index];
  if (message.role !== "user" || part?.type !== "text" || digest(part.text) !== mark.textHash) return;
  let folder = report.root;
  const layers: InstructionLayer[] = [];
  let used = 0;
  for (const [i, raw] of report.layers.entries()) {
    if (!raw || digest(raw) !== mark.layers[i]) break;
    const layer = checkedLayer(raw, folder, i, report.limit - used);
    if (!layer) break;
    layers.push(layer);
    used += layer.used;
    if (folder === path.dirname(folder)) break;
    folder = path.dirname(folder);
  }
  if (!layers.length || (layers.length === mark.layers.length && used !== report.used)) return;
  return {
    state: layers.length < mark.layers.length ? "partial" : "actual", rootKind,
    report: { root: report.root, boundary: report.boundary, limit: report.limit, used, layers },
  };
}

export function firstInstructionInput(decoded: DecodedTranscript, identity: InstructionRoute) {
  const { routeId } = identity;
  const main = routeId === "main";
  const route = decoded.routes.get(routeId);
  const messages = main ? decoded.history : route?.messages ?? [];
  const meta = decoded.meta;
  if (meta && (meta.id !== identity.sessionId || meta.createdAt !== identity.createdAt)) return;
  for (const [index, message] of messages.entries()) {
    const turnId = main ? decoded.mainMessageTurns.get(index) : route?.messageTurns?.[index];
    if (main && meta?.forkedFrom && turnId?.startsWith("fork_")) continue;
    if (!turnId || message.role !== "user") return;
    const view = inspectEvidence(message, turnId, identity);
    return { view: view ?? { state: "unknown" as const }, message, turnId, index };
  }
  return { view: { state: "unstarted" as const } };
}

/** 同一原始回合可能有多条助手回复。截断重写可为首块分配新编号，不得挪用插话。 */
export function rebindInstructionInput(message: DecodedMessage, turnId: string): DecodedMessage {
  const preservedParts = message.preservedParts?.map(item => {
    if (item.type !== type) return item;
    const next = { ...item, turnId } as unknown as Evidence;
    return { ...next, seal: seal(next) };
  });
  return { ...message, preservedParts };
}

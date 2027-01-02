import path from "node:path";
import { setImmediate } from "node:timers/promises";
import { MAX_PDF_PAGES } from "@innocenceharness/attachment-runtime";
import type { ChatMessage, Session, ToolResultPart } from "../../shared/ipc";
import type { SearchFilter, SearchHit, SearchSource } from "../../shared/sessionSearchIpc";
import { pairToolCalls } from "../../shared/toolPairing";
import { searchSegments } from "../../shared/searchSegments";
import { isSessionArchived, listSessions, readableSession } from "../sessions";
import { promptTurnId, sessionTurnId } from "../sessionTurnIdentity";
import { readAttachment, readHistory } from "./history";
import { brief, digest, visibleText, type Address } from "./text";

export interface SearchOptions {
  provisional?(sessionId: string, messageId: string): boolean;
}

export interface Scan extends SearchOptions {
  filter: SearchFilter;
  signal: AbortSignal;
  partial: boolean;
  read?: boolean;
}

export function candidates() {
  return listSessions().filter((row) => !row.aux && !isSessionArchived(row.id))
    .sort((a, b) => b.updatedAt - a.updatedAt);
}

export function revision(row: Session) {
  return JSON.stringify([row.id, row.createdAt, row.title, row.workspaceRoot, row.updatedAt]);
}

export interface SearchText {
  address: Address;
  identity: string;
  text: string;
  current(): Promise<boolean>;
}

function labels(message: ChatMessage) {
  const counts = new Map<string, number>();
  const pairs = new Map<ToolResultPart, { run: number; label: string }>();
  for (const { call, result } of pairToolCalls(message.parts, message.streaming)) {
    const run = (counts.get(call.toolName) ?? 0) + 1;
    counts.set(call.toolName, run);
    if (result) pairs.set(result, { label: brief(call.toolName), run });
  }
  return pairs;
}

/** 按还原后的原始下标定位。核实时只读取指定附件，不根据同名文件或邻近文字猜测。 */
export async function* sources(
  row: Session, scan: Scan, target?: SearchHit,
): AsyncGenerator<SearchText> {
  const { signal, filter, provisional } = scan;
  const wants = (kind: SearchSource) => filter === "all" || filter === kind;
  const { id } = row;
  const record = readableSession(id);
  if (!record || record.aux || isSessionArchived(id)) {
    scan.partial = true;
    return;
  }
  const version = revision(row);
  const current = () => readableSession(id) === record && !record.aux && !isSessionArchived(id) && revision(record) === version;
  const project = row.workspaceRoot && path.basename(row.workspaceRoot.replaceAll("\\", "/"));
  const common = { sessionId: id, title: brief(row.title), ...(project && { project: brief(project, 80) }) };
  if (wants("title")) {
    scan.read = true;
    yield { address: { ...common, source: "title" }, text: visibleText(row.title), identity: digest(version), current: async () => current() };
  }
  if (filter === "title") return;

  const history = await readHistory(record, signal);
  if (history.partial) scan.partial = true;
  if (filter !== "attachment") scan.read = true;
  const count = history.data.length;
  for (let i = target?.messageIndex ?? 0; i < count && (!target || i === target.messageIndex); i++) {
    if (i && i % 128 === 0) await setImmediate(undefined, { signal });
    signal.throwIfAborted();
    const message = history.data[i]!;
    const { role } = message;
    if (provisional?.(id, message.id)) continue;
    const turn = promptTurnId(message) ?? sessionTurnId(message) ?? message.id;
    const pairs = role === "assistant" && wants("tool") ? labels(message) : undefined;
    const runs = wants("message") ? searchSegments(message) : undefined;
    let attachmentNo = 0;
    for (const [partIndex, part] of message.parts.entries()) {
      if (part.type === "attachment") attachmentNo++;
      if (target && target.partIndex !== partIndex) continue;
      const position = { ...common, messageIndex: i, partIndex, role };
      const unchanged = async () => await history.current() && current() && !provisional?.(id, message.id) &&
        history.data.length === count && history.data[i] === message && message.parts[partIndex] === part;
      const identity = (source: unknown) => digest(JSON.stringify([version, count, turn, source]));
      if (part.type === "text" && runs) {
        const text = runs.get(partIndex);
        if (!text?.trim()) continue;
        yield {
          address: { ...position, source: "message" }, identity: identity(digest(text)), text: visibleText(text),
          current: async () => await unchanged() && searchSegments(message).get(partIndex) === text,
        };
      } else if (part.type === "toolResult" && pairs?.has(part)) {
        const content = part.content;
        yield {
          address: { ...position, source: "tool", ...pairs.get(part)! },
          identity: identity([part.toolCallId, part.invocationId, digest(content)]), text: visibleText(content),
          current: async () => await unchanged() && part.content === content,
        };
      } else if (role === "user" && part.type === "attachment" && wants("attachment")) {
        for (const [representationIndex, rep] of part.representations.entries()) {
          if (rep.kind !== "text" || (target && target.representationIndex !== representationIndex)) continue;
          try {
            const text = await readAttachment(part, rep.content, signal);
            scan.read = true;
            const page = rep.page && Number.isSafeInteger(rep.page) && rep.page > 0 && rep.page <= MAX_PDF_PAGES ? rep.page : undefined;
            yield {
              address: { ...position, source: "attachment", label: brief(part.name), attachmentNo, representationIndex, ...(page && { page }) },
              identity: identity([part.source.key, rep.content.key]), text: visibleText(text.data),
              current: async () => await text.current() && await unchanged() && part.representations[representationIndex] === rep,
            };
          } catch {
            signal.throwIfAborted();
            scan.partial = true;
          }
        }
      }
    }
  }
}

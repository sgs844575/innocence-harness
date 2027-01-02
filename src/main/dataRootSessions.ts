import path from "node:path";
import { setImmediate } from "node:timers/promises";
import { decodeTranscript, routeFileBeside, type SessionMetaRecord } from "@innocenceharness/harness-electron";
import { isTranscript, readEvidence, requireMigration, type RootEvidence } from "./dataRootProof";
import { decode, deliverable, manifestName, MAX_MANIFEST_BYTES } from "./pendingInputStorageFormat";
import { deletedSessionIds } from "./sessionDeletion";
import { sessionFileInTree } from "./sessionFiles";
import { sessionIndexEntryOf, sessionRecordFromEntry, type SessionIndexEntry } from "./sessionIndexStore";
import type { SidebarIndexDocument } from "./sidebarIndexStore";

interface Chat {
  entry: SessionIndexEntry;
  main: string;
  members: string[];
  identified: boolean;
}

interface Catalog {
  chats: Map<string, Chat>;
  removed: Set<string>;
  sidebar?: SidebarIndexDocument;
}

const validId = (value: unknown): value is string => typeof value === "string" && /^[a-zA-Z0-9_-]{1,255}$/.test(value);
const validTime = (value: unknown): value is number => typeof value === "number" &&
  Number.isSafeInteger(value) && value >= 0 && Number.isFinite(new Date(value).getTime());

/** 索引只提供旧版元数据和排序提示。损坏时不可在预览阶段调用会挪动原件的加载器。 */
function indexEntries(tree: RootEvidence, removed: Set<string>) {
  const index = new Map<string, SessionIndexEntry>();
  if (!tree.files.has("sessions.json")) return index;
  const raw: unknown = JSON.parse(readEvidence(tree, "sessions.json"));
  requireMigration(Array.isArray(raw), "unknown");
  for (const row of raw) {
    requireMigration(validId(row?.id), "unknown");
    if (removed.has(row.id)) continue;
    requireMigration(!index.has(row.id), "conflict");
    requireMigration(validTime(row.createdAt), "unknown");
    index.set(row.id, sessionIndexEntryOf(sessionRecordFromEntry(row)));
  }
  return index;
}

/** 同一转录可有多行元数据（改名、绑定工作区），但创建身份不能变。 */
function header(text: string, id: string) {
  let last: SessionMetaRecord | undefined;
  for (const line of text.split("\n")) {
    if (!line.includes("session-meta")) continue;
    const row = JSON.parse(line);
    if (row?.type !== "session-meta") continue;
    const meta = decodeTranscript(line).meta;
    requireMigration(meta && validTime(meta.createdAt), "unknown");
    requireMigration(meta.id === id && (!last || last.createdAt === meta.createdAt), "conflict");
    last = meta;
  }
  return last;
}

function readMain(tree: RootEvidence, main: string, id: string, cached?: SessionIndexEntry): Chat {
  const text = readEvidence(tree, main);
  const meta = header(text, id);
  // 无头旧文件必须确实能还原为主路由会话。仅有文件名、索引或任务路由不足以证明。
  requireMigration(meta || decodeTranscript(text).history.length, "unknown");
  requireMigration(!meta || !cached || meta.createdAt === cached.createdAt, "conflict");
  const modified = tree.files.get(main)!.modified;
  const createdAt = meta?.createdAt ?? cached?.createdAt ?? modified;
  requireMigration(validTime(createdAt), "unknown");
  const known = meta ?? cached;
  const entry: SessionIndexEntry = {
    id, createdAt, title: known?.title ?? "新会话", updatedAt: cached?.updatedAt ?? modified,
    messageCount: cached?.messageCount ?? 0, workspaceRoot: known?.workspaceRoot ?? "",
    ...(known?.aux && { aux: true }), ...(known?.forkedFrom && { forkedFrom: known.forkedFrom }),
  };
  return { main, entry, identified: !!known, members: [main] };
}

/** 与启动扫描相同，只按同目录主文件认领路由。前缀相同的独立主文件不能被吞掉。 */
function owner(file: string, names: Set<string>) {
  const stem = path.basename(file, ".jsonl");
  const dir = path.dirname(file);
  if (stem.endsWith(".subagents")) return path.join(dir, stem.slice(0, -".subagents".length) + ".jsonl");
  for (let i = stem.indexOf("_"); i !== -1; i = stem.indexOf("_", i + 1)) {
    const id = stem.slice(0, i);
    const main = path.join(dir, id + ".jsonl");
    if (!names.has(main)) continue;
    requireMigration(routeFileBeside(main, id, stem.slice(i + 1)) === file, "conflict");
    return main;
  }
  return file;
}

async function catalog(tree: RootEvidence, current: () => boolean): Promise<Catalog> {
  const removed = new Set(tree.identity ? deletedSessionIds(tree.root) : []);
  const index = indexEntries(tree, removed);
  const chats = new Map<string, Chat>();
  const names = new Set<string>();
  for (const [relative, item] of tree.files) {
    if (isTranscript(relative)) {
      requireMigration(relative.includes(path.sep) || item.directory, "unknown");
      if (!item.directory && relative.endsWith(".jsonl")) names.add(relative);
    }
  }
  let bytes = 0, count = 0;
  for (const file of names) {
    bytes += tree.files.get(file)!.size;
    if (++count % 32 === 0 || bytes >= 4 * 1024 * 1024) {
      await setImmediate();
      requireMigration(current());
      bytes = 0;
    }
    const main = owner(file, names);
    const id = path.basename(main, ".jsonl");
    requireMigration(validId(id), "unknown");
    requireMigration(!removed.has(id), "conflict");
    if (file !== main) {
      if (!file.endsWith(".subagents.jsonl")) {
        requireMigration(!header(readEvidence(tree, file), path.basename(file, ".jsonl")), "conflict");
      }
      continue;
    }
    requireMigration(!chats.has(id), "conflict");
    chats.set(id, readMain(tree, main, id, index.get(id)));
  }
  for (const file of names) {
    const main = owner(file, names);
    if (file === main) continue;
    // 旁档必须在迁移前即可归属同目录且已经核实的主文件，不能由另一根补齐身份。
    const chat = chats.get(path.basename(main, ".jsonl"));
    requireMigration(chat?.main === main, "unknown");
    chat.members.push(file);
  }
  // 启动也会公开仅出现在索引中的项目，故不可把无法核实的条目当作零。
  for (const id of index.keys()) requireMigration(chats.has(id), "unknown");
  const sidebar = tree.files.has("sidebar.json") ? JSON.parse(readEvidence(tree, "sidebar.json")) : undefined;
  requireMigration(sidebar === undefined || sidebar?.version === 1 && Array.isArray(sidebar.order), "unknown");
  const ordered = new Map(Array.from(index.keys(), (id) => [id, chats.get(id)!] as const));
  for (const [id, item] of chats) ordered.set(id, item);
  return { chats: ordered, removed, sidebar };
}

function checkPending(tree: RootEvidence, source: RootEvidence, from: Catalog, to: Catalog) {
  const ignored = new Set(Array.from(tree === source ? from.removed : to.removed, manifestName));
  for (const [relative, file] of tree.files) {
    if (path.dirname(relative) !== "pending-inputs" || !relative.endsWith(".json")) continue;
    if (ignored.has(path.basename(relative))) continue;
    requireMigration(file.size <= MAX_MANIFEST_BYTES, "unknown");
    const previous = decode(path.basename(relative), readEvidence(tree, relative));
    const chat = from.chats.get(previous.sessionId) ?? to.chats.get(previous.sessionId);
    requireMigration(!chat || chat.entry.createdAt === previous.sessionCreatedAt, "conflict");
    // 源根没有待发目录时，移交器不会触碰旧根的清单。删除标记也必须阻止旧请求重新获准。
    if (tree !== source && !source.files.has(relative) &&
        (from.chats.has(previous.sessionId) || from.removed.has(previous.sessionId))) {
      requireMigration(!previous.records.some((item) => deliverable(previous, item)), "conflict");
    }
  }
}

/** 两根各自合法的主文件合并后可能变成彼此的路由。旧文件启动时还会按日期移入树。 */
function checkLayout(entries: SessionIndexEntry[]) {
  const names = new Set<string>();
  const legacy = new Set<string>();
  for (const { id, file } of entries) {
    const relative = path.join("sessions", file!);
    names.add(relative);
    if (relative.startsWith("transcripts" + path.sep)) legacy.add(id);
  }
  for (const name of names) requireMigration(owner(name, names) === name, "conflict");
  // 启动端将按文件时间为旧文件重新分桶，不能依赖当前路径来排除命名冲突。
  if (legacy.size) {
    const ids = new Set(entries.map(({ id }) => id));
    for (const id of ids) {
      for (let i = id.indexOf("_"); i !== -1; i = id.indexOf("_", i + 1)) {
        const parent = id.slice(0, i);
        requireMigration(!ids.has(parent) || !legacy.has(id) && !legacy.has(parent), "conflict");
      }
    }
  }
}

export interface SessionMerge {
  additional: number;
  transfers: Map<string, string>;
  documents: Map<string, string>;
}

export async function reviewSessions(source: RootEvidence, target: RootEvidence, current: () => boolean): Promise<SessionMerge> {
  const from = await catalog(source, current);
  const to = await catalog(target, current);
  checkPending(source, source, from, to);
  checkPending(target, source, from, to);

  const transfers = new Map<string, string>();
  const entries: SessionIndexEntry[] = [];
  const documents = new Map<string, string>();
  const identities = new Map<string, string>();
  for (const id of [...from.chats.keys(), ...to.chats.keys()]) {
    const previous = identities.get(id.toLowerCase());
    requireMigration(!previous || previous === id, "conflict");
    identities.set(id.toLowerCase(), id);
  }
  for (const [id, chat] of from.chats) {
    const prior = to.chats.get(id);
    requireMigration(!to.removed.has(id), "conflict");
    if (prior) {
      const before = prior.entry, after = chat.entry;
      requireMigration(prior.identified && chat.identified && before.createdAt === after.createdAt &&
        before.aux === after.aux && before.forkedFrom?.sessionId === after.forkedFrom?.sessionId &&
        before.forkedFrom?.messageId === after.forkedFrom?.messageId &&
        (!before.workspaceRoot || !after.workspaceRoot || before.workspaceRoot === after.workspaceRoot), "conflict");
    }
    // 跨日期桶、旧布局也只覆盖已有的那一组，避免启动时重扫到已撤销的旧轮次。
    const main = prior?.main ?? (chat.main.startsWith("sessions" + path.sep) ? chat.main :
      sessionFileInTree("sessions", id, chat.entry.createdAt));
    const incoming = new Set(chat.members.map((name) => path.basename(name)));
    const existing = new Set(prior?.members);
    // 不能让共同会话的历史路由或档案在当前根已移除后因复制时跳过而重新可用。
    if (prior) requireMigration(prior.members.every((name) => incoming.has(path.basename(name))), "conflict");
    for (const file of chat.members) {
      const dest = path.join(path.dirname(main), path.basename(file));
      requireMigration(!target.files.has(dest) || existing.has(dest), "conflict");
      transfers.set(file, dest);
    }
    entries.push({ ...chat.entry, file: path.relative("sessions", main) });
  }
  const unique = [...to.chats.values()].filter((chat) => !from.chats.has(chat.entry.id));
  for (const { entry, main } of unique) entries.push({ ...entry, file: path.relative("sessions", main) });
  checkLayout(entries);
  if (entries.length || source.files.has("sessions.json") || target.files.has("sessions.json")) {
    documents.set("sessions.json", JSON.stringify(entries));
  }
  if (from.sidebar || to.sidebar) {
    const sidebar = { ...(from.sidebar ?? to.sidebar) };
    for (const key of ["archived", "pinned", "unread"] as const) {
      sidebar[key] = Object.fromEntries(entries.map(({ id }) => [
        id, (from.chats.has(id) ? from : to).sidebar?.[key]?.[id] === true,
      ]));
    }
    documents.set("sidebar.json", JSON.stringify(sidebar));
  }
  return { additional: unique.filter(({ entry }) => !entry.aux).length, transfers, documents };
}

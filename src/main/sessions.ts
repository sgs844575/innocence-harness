// Session store facade: owns the in-memory session table (order + records)
// and assembles the storage responsibilities behind the stable exports —
// sessionIndexStore.ts (index I/O), sessionFiles.ts (date-partitioned
// sessions/ tree, scan + legacy migration), sessionHydration.ts (lazy
// transcript hydration incl. corrupt-transcript self-heal), sessionMessages.ts
// (message mutation). 历史不丢的契约：JSONL 转录文件是事实源（自描述
// session-meta 行 + 追加式实时落盘由运行时负责），sessions.json 只是可由
// 启动扫描重建的缓存。The module stays electron-free so vitest can exercise
// it directly; initSessionStore(dir) runs once from the main entry.
import path from "node:path";
import { DEFAULT_ROUTE_ID, routeFileBeside } from "@innocenceharness/harness-electron";
import {
  persistSessionIndex,
  publicSessionView,
  sessionIndexEntryOf,
  sessionIndexFile,
  type SessionRecord,
} from "./sessionIndexStore";
import {
  sessionFileInTree,
  sessionsRoot,
} from "./sessionFiles";
import { hydrateSessionMessages } from "./sessionHydration";
import { readTranscriptSummary } from "./sessionMetaRecovery";
import { reconcileTranscript, restoreSessionRecords } from "./sessionStartup";
import { deleteSessionFiles, recoverSessionDeletions } from "./sessionDeletion";
import { allocateSessionScratchDir, removeSessionScratchDir } from "./sessionScratch";
import { TurnReviewArchive } from "./turnReviewArchive";
import { createPendingInputStore, type PendingInputStore } from "./pendingInputStore";
import { bindPromptTurn, sessionTurnId } from "./sessionTurnIdentity";
import { appendSessionMessage, applyPromptTitle, updateSessionMessage } from "./sessionMessages";
import { planSessionRewind, type SessionRewind } from "./sessionRewind";
import { appendSessionHeader, metaOf, replaceSessionTranscript, type SessionHeader } from "./sessionTranscriptSnapshot";
import {
  createForkWorktree,
  discardForkWorktree,
  forkMessagePrefix,
  forkSessionRecord,
  forkWorktreeSessionRecord,
  type SessionForkOptions,
} from "./sessionFork";
import { createSidebarIndexStore, type SidebarIndexStore, type SidebarState } from "./sidebarIndexStore";
import {
  readSubagentHistory,
  subagentHistoryFile,
  type SubagentHistoryEntry,
} from "./subagentHistoryStore";
import type { SidebarContainer } from "../shared/sidebarIpc";
import type { ChatContextUsageSnapshot, ChatMessage, Session } from "../shared/ipc";

export type { SessionRecord } from "./sessionIndexStore";

const sessions = new Map<string, SessionRecord>();
// Newest first when listing, mirroring a typical chat sidebar.
const order: string[] = [];
let storeDir: string | null = null;
let sidebarStore: SidebarIndexStore | null = null;
/** id → 主转录绝对路径（扫描/创建时登记；运行时落盘与读取都走这里）。 */
const fileMap = new Map<string, string>();
/** id → 已落盘的最后一条 session-meta 行（变化才追加，避免索引级写放大）。 */
const metaOnDisk = new Map<string, SessionHeader>();
const pendingScan = new Set<string>();
const createdHere = new WeakSet<SessionRecord>();
const deleting = new Set<string>();
let notifyRepair: (() => void) | undefined;

function currentSidebarSessions(): Session[] {
  return order.map((id) => sessions.get(id)).filter((record): record is SessionRecord => record !== undefined).map(publicSessionView);
}

function syncSidebar(): void {
  sidebarStore?.replaceSessions(currentSidebarSessions());
}

function persistIndex(): void {
  persistSessionIndex(
    sessionIndexFile(storeDir),
    order.map((id) => sessionIndexEntryOf(sessions.get(id)!)),
  );
}

function sameMeta(a: SessionHeader, b: SessionHeader): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

/** 元数据变化时向转录文件追加一条 session-meta 行（last-wins 自描述）。 */
function syncSessionMeta(record: SessionRecord, strict = false): void {
  const file = fileMap.get(record.id);
  if (!file) {
    if (strict && storeDir) throw new Error("Session history unavailable");
    return;
  }
  const next = metaOf(record);
  const prev = metaOnDisk.get(record.id);
  if (prev && sameMeta(prev, next)) return;
  try {
    appendSessionHeader(file, next);
    delete record.verified;
    metaOnDisk.set(record.id, next);
  } catch {
    if (strict) throw new Error("Could not rename session");
  }
}

function hydrate(record: SessionRecord): void {
  const file = fileMap.get(record.id);
  const retry = pendingScan.has(record.id);
  let repaired = retry;
  if (file && retry) {
    const summary = readTranscriptSummary(file, record.id);
    if (!summary) throw new Error("Session history unavailable");
    reconcileTranscript(record, summary);
    if (summary.meta) metaOnDisk.set(record.id, metaOf(record));
  }
  hydrateSessionMessages(record, {
    transcriptFile: file ?? null,
    persistIndex,
    verifyHeader(header) {
      if (!file || !record.verified || metaOnDisk.has(record.id)) return;
      // 缓存命中时复用本次读取。若头部不符，按启动恢复的同一规则查找本会话最后一条有效记录。
      if (!header || !sameMeta(metaOf(header), metaOf(record))) {
        const summary = readTranscriptSummary(file, record.id);
        if (!summary?.meta) throw new Error("Session history unavailable");
        repaired = !sameMeta(metaOf(summary.meta), metaOf(record));
        reconcileTranscript(record, summary);
      }
      metaOnDisk.set(record.id, metaOf(record));
    },
  });
  // 旧布局文件没有 session-meta 行：水合后补写一条，令其自此自描述。
  syncSessionMeta(record);
  if (repaired) {
    pendingScan.delete(record.id);
    persistIndex();
    syncSidebar();
    notifyRepair?.();
  }
}

/**
 * Loads the persisted index — then makes the sessions/ tree authoritative:
 * legacy flat transcripts migrate into the date tree, and every scanned file
 * the index does not know about is rebuilt from its own session-meta row (or
 * file mtime). The index is a rebuildable cache, never the sole entry point.
 * Idempotent; call once at app start (tests may re-init).
 */
export function initSessionStore(userDataDir: string, onRepair?: () => void): void {
  storeDir = userDataDir;
  reviews = new TurnReviewArchive(userDataDir);
  waiting = createPendingInputStore(userDataDir);
  notifyRepair = onRepair;
  sessions.clear();
  order.length = 0;
  fileMap.clear();
  metaOnDisk.clear();
  pendingScan.clear();
  recoverSessionDeletions(storeDir, undefined, dropSessionData);
  const { restored, dirty } = restoreSessionRecords(storeDir);
  for (const [id, { record, file, meta, retry }] of restored) {
    sessions.set(id, record);
    order.push(id);
    if (file) fileMap.set(id, file);
    if (meta) metaOnDisk.set(id, meta);
    if (retry) pendingScan.add(id);
  }
  if (dirty) persistIndex();
  sidebarStore = createSidebarIndexStore(storeDir, currentSidebarSessions());
  syncSidebar();
}

let reviews: TurnReviewArchive | undefined;
let waiting: PendingInputStore | undefined;

export function pendingInputs(): PendingInputStore | undefined {
  return waiting;
}

function dropSessionData(id: string) {
  const reviewsDone = reviews?.drop(id);
  const inputsDone = waiting?.drop(id);
  if (reviewsDone && inputsDone) return Promise.all([reviewsDone, inputsDone]).then(() => {});
  return reviewsDone ?? inputsDone;
}

export function turnReviews(): TurnReviewArchive | undefined {
  return reviews;
}

export function listSessions(): Session[] {
  return order.map((id) => publicSessionView(sessions.get(id)!));
}

/** 文件暂不可读时，旧索引不足以判断会话已过期。 */
export function listSessionsForAutoArchive(): Session[] {
  return listSessions().filter(({ id }) => !pendingScan.has(id) && !deleting.has(id));
}

export function createSession(options?: { title?: string; workspaceRoot?: string; aux?: boolean; bindScratch?: boolean }): Session {
  const id = `sess_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
  const now = Date.now();
  const record: SessionRecord = {
    id,
    title: options?.title?.trim() || "新会话",
    createdAt: now,
    updatedAt: now,
    messageCount: 0,
    workspaceRoot: options?.workspaceRoot || (options?.bindScratch ? allocateSessionScratchDir(id) : ""),
    ...(options?.aux === true ? { aux: true } : {}),
    messages: [],
    messagesLoaded: true, // Fresh session: nothing on disk to restore.
  };
  if (storeDir) {
    const file = sessionFileInTree(sessionsRoot(storeDir), id, now);
    record.file = path.relative(sessionsRoot(storeDir), file);
    fileMap.set(id, file);
  }
  sessions.set(id, record);
  createdHere.add(record);
  order.unshift(id);
  syncSessionMeta(record); // 自出生即自描述
  persistIndex();
  syncSidebar();
  return publicSessionView(record);
}

/** 先阻止新请求进入，再交由运行时收尾。释放或落盘失败后允许在原会话重试。 */
export async function deleteAfterDispose(id: string, release: () => Promise<void>): Promise<void> {
  if (deleting.has(id)) throw new Error("Session is being deleted");
  deleting.add(id);
  try {
    await release();
    deleteSession(id);
    await Promise.all([reviews?.settled(id), waiting?.settled(id)]);
  } finally {
    deleting.delete(id);
  }
}

export function deleteSession(id: string): void {
  const removed = sessions.get(id);
  if (!removed) return;
  const verified = metaOnDisk.get(id);
  if (storeDir) {
    deleteSessionFiles(storeDir, id, fileMap.get(id), () => {
      const entries = order.filter((key) => key !== id).map((key) => sessionIndexEntryOf(sessions.get(key)!));
      persistSessionIndex(sessionIndexFile(storeDir), entries, true);
    }, dropSessionData);
  }
  sessions.delete(id);
  fileMap.delete(id);
  metaOnDisk.delete(id);
  pendingScan.delete(id);
  const idx = order.indexOf(id);
  if (idx >= 0) order.splice(idx, 1);
  syncSidebar();
  // 无项目会话的暂存目录随会话一并清理（尽力而为，失败不阻断删除；异步
  // 不阻塞主进程，见 sessionScratch.ts）。
  // 索引尚未核实时，任何其他会话都可能仍引用该目录。避免为清理临时目录而读取所有转录。
  if (verified && !pendingScan.size && metaOnDisk.size === sessions.size) {
    void removeSessionScratchDir(id, undefined, {
      workspaceRoot: verified.workspaceRoot || removed.workspaceRoot, others: () => metaOnDisk.values(),
    });
  }
}

/** 子代理运行档案（sidecar 回放用；渲染层按激活会话拉取建档）。 */
export function listSubagentHistory(sessionId: string): SubagentHistoryEntry[] {
  return readSubagentHistory(subagentHistoryFile(fileMap.get(sessionId) ?? null, sessionId), sessionId);
}

/** 子代理档案落盘路径（lifecycle 事件转发热路径用）；未知会话 → null。 */
export function sessionSubagentHistoryFile(sessionId: string): string | null {
  return subagentHistoryFile(fileMap.get(sessionId) ?? null, sessionId);
}

/**
 * M1 会话 fork（存储编排半边）：按用户消息切口把父会话的已水合历史分叉成
 * 新会话——种子转录走既有 hydration/运行时播种路径，索引记录 forkedFrom
 * 血缘。无效切口（未知 id / 非用户消息）或父会话不存在返回 undefined。
 * worktree 模式（A:95）：父工作区自 HEAD 建分离工作树并绑定为新会话根
 *（父工作树因根切换天然禁入）；非 Git/创建失败同样返回 undefined。
 */
export async function forkSession(
  parentId: string,
  options?: SessionForkOptions,
): Promise<Session | undefined> {
  const parent = sessions.get(parentId);
  if (!parent) return undefined;
  if (deleting.has(parentId)) throw new Error("Session is being deleted");
  // 显式切口必须是非空消息 id；缺省整个 options 仍表示整段分叉。
  if (options !== undefined && Object.hasOwn(options, "upToMessageId")) {
    const upToMessageId = options.upToMessageId;
    if (typeof upToMessageId !== "string" || upToMessageId.trim() === "") return undefined;
  }
  if (!parent.messagesLoaded) hydrate(parent);
  const prefix = forkMessagePrefix(parent.messages, options?.upToMessageId);
  if (prefix === undefined) return undefined;
  const id = `sess_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
  let worktreeRoot: string | undefined;
  if (options?.worktree === true) {
    worktreeRoot = await createForkWorktree(parent.workspaceRoot ?? "", id);
    if (!worktreeRoot) return undefined;
  }
  const record = worktreeRoot
    ? forkWorktreeSessionRecord(parent, prefix, {
        id,
        now: Date.now(),
        upToMessageId: options?.upToMessageId,
        worktreeRoot,
      })
    : forkSessionRecord(parent, prefix, {
        id,
        now: Date.now(),
        upToMessageId: options?.upToMessageId,
      });
  if (storeDir) {
    const file = sessionFileInTree(sessionsRoot(storeDir), id, record.createdAt);
    const meta = metaOf(record);
    try {
      const inherited = replaceSessionTranscript(file, meta, prefix, "fork");
      void reviews?.fork(parentId, id, inherited, parent.workspaceRoot).catch(() => {});
    } catch (error) {
      if (worktreeRoot) await discardForkWorktree(parent.workspaceRoot!, worktreeRoot);
      throw error;
    }
    record.file = path.relative(sessionsRoot(storeDir), file);
    fileMap.set(id, file);
    metaOnDisk.set(id, meta);
  }
  sessions.set(id, record);
  createdHere.add(record);
  order.unshift(id);
  persistIndex();
  syncSidebar();
  return publicSessionView(record);
}

export function getSession(id: string): SessionRecord | undefined {
  return sessions.get(id);
}

/** 仅供不应触发水合、索引修复或文件迁移的宿主读取面。 */
export function readableSession(id: string): SessionRecord | undefined {
  return deleting.has(id) || pendingScan.has(id) ? undefined : sessions.get(id);
}

/** 本次启动新建的会话不依赖旧任务目录的扫描结果。 */
export function createdInCurrentStore(id: string): boolean {
  const session = readableSession(id);
  return !!session && createdHere.has(session);
}

/** 会话转录文件绝对路径（「复制任务路径」菜单项）；未知会话 → null。 */
export function getSessionTranscriptPath(id: string): string | null {
  return sessions.has(id) ? fileMap.get(id) ?? null : null;
}

/**
 * 运行时转录文件解析端口（HarnessRuntime transcriptFileFor）：主路由 =
 * 会话主文件；其他路由 = 同目录 `<id>_<routeId>.jsonl`（安全段校验与包内
 * 写路径同源）。未知会话 → null（运行时跳过持久化并告警——创建会话必先于
 * 任何发送）。
 */
export function runtimeTranscriptFileFor(sessionId: string, routeId: string): string | null {
  const file = fileMap.get(sessionId);
  if (!file) return null;
  return routeId === DEFAULT_ROUTE_ID || routeId === "" ? file : routeFileBeside(file, sessionId, routeId);
}

export function listMessages(id: string): ChatMessage[] {
  const record = sessions.get(id);
  if (!record) return [];
  if (!record.messagesLoaded) hydrate(record);
  return record.messages;
}

/** 所有写入路径（含没有经过历史界面的后台调用）必须先成功读取完整会话。 */
export function requireSessionHistory(id: string): SessionRecord {
  const record = sessions.get(id);
  if (!record || deleting.has(id)) throw new Error("Session history unavailable");
  if (!record.messagesLoaded) hydrate(record);
  return record;
}

/** 计费归属只采用已确认的自描述身份。启动扫描失败暂用的索引时间不能作为账户键。 */
export function durableSessionCreatedAt(id: string): number | undefined {
  if (!sessions.has(id)) return;
  const record = requireSessionHistory(id);
  if (metaOnDisk.get(id)?.createdAt !== record.createdAt) syncSessionMeta(record);
  if (pendingScan.has(id) || metaOnDisk.get(id)?.createdAt !== record.createdAt) {
    throw new Error("Session identity unavailable");
  }
  return record.createdAt;
}

/** 只供运行时播种时读取尚无容量的累计，普通查询保留无快照状态。 */
export function getContextUsage(
  sessionId: string, options?: { includeCacheOnly?: boolean },
): ChatContextUsageSnapshot | null {
  const record = sessions.get(sessionId);
  if (!record) return null;
  if (!record.messagesLoaded) hydrate(record);
  if (record.contextUsage?.cacheOnly && !options?.includeCacheOnly) return null;
  return record.contextUsage ?? null;
}

/** 运行时钩子回写最新快照（转录行是持久真相；此处只更新内存面）。 */
export function updateContextUsage(sessionId: string, snapshot: ChatContextUsageSnapshot): void {
  const record = sessions.get(sessionId);
  if (record) record.contextUsage = snapshot;
}

/** 引导输入属于当前回合，排在尚未开始的人工回合前面。返回原消息编号供未消费时转队尾。 */
export function placeSteeredInput(id: string): string | undefined {
  const { messages } = requireSessionHistory(id);
  const input = messages.at(-1);
  if (input?.role !== "user") return;
  const active = messages.findIndex((message) => message.role === "assistant" && message.streaming);
  if (active >= 0) {
    bindPromptTurn(input, sessionTurnId(messages[active]!));
    const queued = messages.findIndex((message, i) => i > active && message.role === "user" &&
      messages[i + 1]?.role === "assistant" && messages[i + 1]?.streaming);
    if (queued >= 0) {
      messages.pop();
      messages.splice(queued, 0, input);
    }
  }
  return input.id;
}

export function appendMessage(id: string, message: ChatMessage, promotedInputId?: string): void {
  const record = requireSessionHistory(id);
  if (promotedInputId && message.role === "assistant") {
    const index = record.messages.findIndex((m) => m.role === "user" && m.id === promotedInputId);
    if (index >= 0) {
      bindPromptTurn(record.messages[index]!);
      record.messages.push(...record.messages.splice(index, 1));
    }
  }
  appendSessionMessage(record, message);
  commitMessageList(record);
}

/** 未确认输入只在当前时间线占位。标题会随元数据写入转录，须等真实入账。 */
export function appendWaitingPrompt(id: string, prompt: ChatMessage): void {
  const record = requireSessionHistory(id);
  appendSessionMessage(record, prompt, true);
  commitMessageList(record);
}

export function confirmWaitingPrompt(id: string, prompt: ChatMessage): boolean {
  const record = sessions.get(id);
  if (!record?.messages.includes(prompt)) return false;
  const previous = record.title;
  applyPromptTitle(record, prompt);
  if (previous === record.title) return false;
  commitMessageList(record);
  return true;
}

/** 仅撤回本次提交的临时对象。未入账的输入不能在分叉或重写历史时变成正式消息。 */
export function withdrawUnsent(id: string, prompt: ChatMessage, placeholder?: ChatMessage): number[] {
  const record = sessions.get(id);
  if (!record?.messages.includes(prompt)) return [];
  const indices = [record.messages.indexOf(prompt)];
  if (placeholder && record.messages.includes(placeholder)) indices.push(record.messages.indexOf(placeholder));
  record.messages = record.messages.filter((m) => m !== prompt && m !== placeholder);
  record.messageCount = record.messages.length;
  commitMessageList(record);
  return indices;
}

/** 手动运行真正开始后才发布两条消息。不能排到后来已入队的人工输入之后。 */
export function insertAutomationTurn(id: string, index: number, prompt: ChatMessage, assistant: ChatMessage): void {
  const record = requireSessionHistory(id);
  const tail = record.messages.length;
  if (!Number.isInteger(index) || index < 0 || index > tail) throw new Error("Invalid automation position");
  appendSessionMessage(record, prompt);
  appendSessionMessage(record, assistant);
  if (index < tail) record.messages.splice(index, 0, ...record.messages.splice(tail, 2));
  commitMessageList(record);
}

function commitMessageList(record: SessionRecord): void {
  const { id } = record;
  syncSessionMeta(record); // 首条用户消息改题后同步自描述头
  const idx = order.indexOf(id);
  if (idx > 0) {
    order.splice(idx, 1);
    order.unshift(id);
  }
  persistIndex();
  syncSidebar();
}

/**
 * 渲染层乐观消息 id 透传：发送/编辑重发的乐观气泡 id 由渲染层先行生成并
 * 随 IPC 带上，主进程落账沿用同一 id——否则乐观气泡的本地 id 不在存储里，
 * 紧接着的编辑重发会因截断找不到消息而报 "message not found"。请求的 id
 * 为合法字符串且会话内未占用时采用；否则（旧渲染层不带 id、id 冲突）回退
 * 到本地生成。
 */
export function adoptMessageId(sessionId: string, requested: unknown): string {
  if (typeof requested === "string" && requested.length > 0 && requested.length <= 128) {
    const record = sessions.get(sessionId);
    if (record) {
      if (!record.messagesLoaded) hydrate(record);
      if (!record.messages.some((m) => m.id === requested)) return requested;
    }
  }
  return `msg_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}_u`;
}

/**
 * 编辑重发的存储截断：删掉 fromMessageId（含）及其后所有消息，并按保留
 * 消息整档重写主转录（重启后 hydration 与运行时播种都以重写文件为准，
 * 被替换的轮次不会复活）。会话或消息不存在返回 undefined 由调用方报错。
 */
export function truncateMessagesFrom(id: string, fromMessageId: string): SessionRewind | undefined {
  const record = sessions.get(id);
  if (!record) return undefined;
  requireSessionHistory(id);
  const rewind = planSessionRewind(record.messages, fromMessageId);
  if (!rewind) return undefined;
  if (storeDir) {
    const file = fileMap.get(id);
    if (!file) throw new Error("Missing session transcript path");
    const meta = metaOf(record);
    replaceSessionTranscript(file, meta, rewind.keptMessages, "rewind", record.contextUsage);
    delete record.verified;
    metaOnDisk.set(id, meta);
  }
  const retired = record.messages.filter((message, i) => rewind.keptMessages[i] !== message);
  void reviews?.forget(id, retired).catch(() => {});
  record.messages = rewind.keptMessages.slice();
  record.messageCount = record.messages.length;
  record.updatedAt = Date.now();
  persistIndex();
  syncSidebar();
  return rewind;
}

/** 活卡定位只需单个会话的状态，避免为每张卡复制整份侧栏。 */
export function isSessionArchived(id: string): boolean {
  return sidebarStore?.isArchived(id) === true;
}

export function getSidebarState(): SidebarState {
  return sidebarStore?.getSidebarState() ?? {
    version: 1,
    order: [],
    archived: {},
    pinned: {},
    unread: {},
    groups: [],
    ungrouped: [],
    projectOrder: [],
    manualProjectOrders: {},
    manualUngrouped: false,
    projects: [],
  };
}

export function archiveSession(id: string, archived: boolean): void {
  if (!sidebarStore) throw new Error("sidebar store not initialized");
  sidebarStore.archiveSession(id, archived);
}

export function pinSession(id: string, pinned: boolean): void {
  if (!sidebarStore) throw new Error("sidebar store not initialized");
  sidebarStore.pinSession(id, pinned);
}

export function markSessionUnread(id: string, unread: boolean): void {
  if (!sidebarStore) throw new Error("sidebar store not initialized");
  sidebarStore.markSessionUnread(id, unread);
}

export function renameSession(id: string, title: string): Session {
  const record = sessions.get(id);
  const normalized = title.trim().replace(/\s+/g, " ").slice(0, 80);
  if (!record) throw new Error("unknown session");
  if (!normalized) throw new Error("session title is empty");
  requireSessionHistory(id);
  syncSessionMeta({ ...record, title: normalized }, true);
  record.title = normalized;
  delete record.verified;
  record.updatedAt = Date.now();
  order.splice(order.indexOf(id), 1);
  order.unshift(id);
  persistIndex();
  syncSidebar();
  return publicSessionView(record);
}

export function reorderSessions(container: SidebarContainer, orderedIds: readonly string[]): void {
  if (!sidebarStore) throw new Error("sidebar store not initialized");
  sidebarStore.reorderSessions(container, orderedIds);
}

export function moveSession(id: string, target: SidebarContainer, beforeId?: string): void {
  if (!sidebarStore) throw new Error("sidebar store not initialized");
  sidebarStore.moveSession(id, target, beforeId);
}

export function reorderSidebarContainers(kind: "projects" | "groups", orderedIds: readonly string[]): void {
  if (!sidebarStore) throw new Error("sidebar store not initialized");
  sidebarStore.reorderContainers(kind, orderedIds);
}

export function upsertSidebarGroup(group: { id: string; name: string; collapsed?: boolean; sessionIds?: readonly string[]; color?: string }): void {
  if (!sidebarStore) throw new Error("sidebar store not initialized");
  sidebarStore.upsertSidebarGroup(group);
}

export function deleteSidebarGroup(id: string): void {
  if (!sidebarStore) throw new Error("sidebar store not initialized");
  sidebarStore.deleteSidebarGroup(id);
}

export function setSidebarGroupCollapsed(id: string, collapsed: boolean): void {
  if (!sidebarStore) throw new Error("sidebar store not initialized");
  sidebarStore.setSidebarGroupCollapsed(id, collapsed);
}

export function updateMessage(
  sessionId: string,
  messageId: string,
  patch: Partial<ChatMessage> | ((message: ChatMessage) => void),
): void {
  const record = sessions.get(sessionId);
  if (!record) return;
  updateSessionMessage(record, messageId, patch);
}

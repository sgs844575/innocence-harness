import { turnReviewDiff, type StoredTurnReview, type TurnReviewRecord, type TurnReviewStore } from "@innocenceharness/task-workspace";
import type { ChatMessage } from "../shared/ipc";
import type { TurnReviewQuery, TurnReviewView } from "../shared/turnReviewIpc";
import { sessionTurnId } from "./sessionTurnIdentity";
import { getSession, requireSessionHistory, turnReviews } from "./sessions";

const MAX_VIEW_BYTES = 1024 * 1024;
// 每个已选或可选区块最多增加一个 43 字符的操作标识和一条决定。
const HUNK_ACTION_BYTES = 84;
const saveFailed = new WeakSet<ChatMessage>();

/** 限定已由宿主登记的主路由。取消、删除或已移除的历史不能迟到落盘。 */
export async function saveTurnReview(record: TurnReviewRecord): Promise<void> {
  const session = getSession(record.sessionId);
  if (record.routeId !== "main" || !session || session.aux) return;
  const message = session.messages.find((item) => sessionTurnId(item) === record.turnId);
  if (!message) return;
  try {
    await turnReviews()?.save(record);
    saveFailed.delete(message);
  } catch {
    saveFailed.add(message);
  }
}

async function viewOf(record: StoredTurnReview, store: TurnReviewStore): Promise<TurnReviewView> {
  const files: TurnReviewView["files"] = record.files.map(({ path, sources, beforeHash, afterHash }) => ({
    path, sources, change: beforeHash === null ? "created" : afterHash === null ? "deleted" : "modified",
    kind: "large", hunks: [],
  }));
  // 预留响应头、提示以及每条路径，超出预算只省略预览，保留完整的文件清单。
  let remaining = MAX_VIEW_BYTES - Buffer.byteLength(JSON.stringify(files)) - (files.length + 1) * 256;
  // 优先为先前已处理的区块留出预览空间。即使其他路径的可见性改变，也不打乱原始文件列表。
  const order = [...record.files.entries()].sort(([, a], [, b]) =>
    Number(!!b.hunkDecisions?.length) - Number(!!a.hunkDecisions?.length));
  for (const [index, file] of order) {
    const { path, beforeHash, afterHash } = file;
    const before = beforeHash === null ? null : await store.content(beforeHash);
    const after = afterHash === null ? null : await store.content(afterHash);
    const diff = turnReviewDiff(path, before, after);
    const actions = before && after && diff.hunks.length > 1 ? HUNK_ACTION_BYTES * diff.hunks.length : 0;
    const size = Buffer.byteLength(JSON.stringify(diff)) + actions;
    if (size <= remaining) {
      remaining -= size;
      files[index] = { ...files[index]!, kind: diff.kind, hunks: diff.hunks };
    }
  }
  return { state: "recorded", issues: [...record.issues], files };
}

/** 以会话当前仍可见的唯一助手消息确定持久轮次，不能使用外部传入的身份或路径。 */
export function resolveTurnReview(request: TurnReviewQuery) {
  if (!request || typeof request.sessionId !== "string" || typeof request.messageId !== "string" ||
      !request.sessionId || !request.messageId) throw new Error("Invalid review request");
  const { sessionId, messageId } = request;
  const session = requireSessionHistory(sessionId);
  const matches = session.messages.filter((item) => item.id === messageId);
  const message = matches[0];
  if (session.aux || matches.length !== 1 || !message || message.role !== "assistant" || message.streaming) {
    throw new Error("Turn unavailable");
  }
  const turnId = sessionTurnId(message);
  const inherited = !!session.forkedFrom && turnId?.startsWith("fork_");
  return { session, message, turnId, inherited, failed: saveFailed.has(message) };
}

type Decorate = (
  query: TurnReviewQuery, record: StoredTurnReview, view: TurnReviewView, store: TurnReviewStore,
) => Promise<TurnReviewView>;
type Filter = (record: StoredTurnReview) => Promise<StoredTurnReview>;

/** 自动化历史按需读取原轮清单。完整文件内容和逐行差异留到打开审查时再读取。 */
export async function turnReviewSummary(request: TurnReviewQuery, filter: Filter) {
  const { session, message, turnId, inherited, failed } = resolveTurnReview(request);
  if (!turnId || inherited || failed) return;
  const result = await turnReviews()?.read(request.sessionId, turnId, async (stored) => {
    const record = await filter(stored);
    return { fileCount: record.files.length, partial: record.issues.length > 0 };
  });
  if (result && requireSessionHistory(request.sessionId) === session && session.messages.includes(message)) return result;
}

/** 历史差异只取前后两份快照，当前状态另由可选的主机端口判定。 */
export async function queryTurnReview(request: TurnReviewQuery, decorate?: Decorate, filter?: Filter): Promise<TurnReviewView> {
  const { session, message, turnId, inherited, failed } = resolveTurnReview(request);
  const { sessionId } = request;
  if (failed) return { state: "recorded", issues: ["storage"], files: [] };
  const empty: TurnReviewView = { state: "missing", ...(inherited && { inherited: true }), issues: [], files: [] };
  if (!turnId) return empty;
  try {
    const view = await turnReviews()?.read(sessionId, turnId, async (stored, store) => {
      const record = filter ? await filter(stored) : stored;
      const original = await viewOf(record, store);
      if (!decorate || inherited) return original;
      // 工作区离线或当前权限不可核实时，历史仍可回看。
      return decorate(request, record, original, store).catch(() => original);
    });
    if (!view) return empty;
    if (requireSessionHistory(sessionId) !== session || !session.messages.includes(message)) throw new Error();
    return inherited ? { ...view, inherited: true } : view;
  } catch {
    // 文件系统异常可能带本机绝对路径，不透传到客户端。
    throw new Error("Turn review unavailable");
  }
}

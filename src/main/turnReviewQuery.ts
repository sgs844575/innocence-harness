import { turnReviewDiff, type StoredTurnReview, type TurnReviewRecord, type TurnReviewStore } from "@innocenceharness/task-workspace";
import type { ChatMessage } from "../shared/ipc";
import type { TurnReviewQuery, TurnReviewView } from "../shared/turnReviewIpc";
import { sessionTurnId } from "./sessionTurnIdentity";
import { getSession, requireSessionHistory, turnReviews } from "./sessions";

const MAX_VIEW_BYTES = 1024 * 1024;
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
  const issues = new Set(record.issues);
  const files: TurnReviewView["files"] = record.files.map(({ path, sources, beforeHash, afterHash }) => ({
    path, sources, change: beforeHash === null ? "created" : afterHash === null ? "deleted" : "modified",
    kind: "large", hunks: [],
  }));
  // 预留响应头、提示以及每条路径，超出预算只省略预览，保留完整的文件清单。
  let remaining = MAX_VIEW_BYTES - Buffer.byteLength(JSON.stringify(files)) - 256;
  for (const [index, file] of record.files.entries()) {
    const { path, beforeHash, afterHash } = file;
    const before = beforeHash === null ? null : await store.content(beforeHash);
    const after = afterHash === null ? null : await store.content(afterHash);
    const diff = turnReviewDiff(path, before, after);
    const size = Buffer.byteLength(JSON.stringify(diff));
    if (size > remaining) issues.add("limit");
    else {
      remaining -= size;
      files[index] = { ...files[index]!, kind: diff.kind, hunks: diff.hunks };
    }
  }
  return { state: "recorded", issues: [...issues], files };
}

/** 不允许调用者指定任意工作区或文件。只比较两份历史快照，不读取当前工作区。 */
export async function queryTurnReview(request: TurnReviewQuery): Promise<TurnReviewView> {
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
  if (saveFailed.has(message)) return { state: "recorded", issues: ["storage"], files: [] };
  const inherited = session.forkedFrom && turnId?.startsWith("fork_");
  const empty: TurnReviewView = { state: "missing", ...(inherited && { inherited: true }), issues: [], files: [] };
  if (!turnId) return empty;
  try {
    const view = await turnReviews()?.read(sessionId, turnId, viewOf);
    if (!view) return empty;
    if (requireSessionHistory(sessionId) !== session || !session.messages.includes(message)) throw new Error();
    return inherited ? { ...view, inherited: true } : view;
  } catch {
    // 文件系统异常可能带本机绝对路径，不透传到客户端。
    throw new Error("Turn review unavailable");
  }
}

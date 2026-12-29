import {
  TURN_REVIEW_MAX_FILES, TURN_REVIEW_MAX_HUNKS, projectTurnReview, sha256Bytes,
  type StoredTurnReview, type TurnReviewStore,
} from "@innocenceharness/task-workspace";
import type {
  TurnReviewApprovalFile, TurnReviewCommand, TurnReviewPartSelection, TurnReviewSelection,
} from "../shared/turnReviewIpc";
import { projection, selectedFiles, type Entry, type FileKey } from "./turnRestoreFiles";

const id = (value: unknown) => typeof value === "string" && !!value.trim() && value.length <= 1024;
const signed = (value: unknown) => typeof value === "string" && /^[a-zA-Z0-9_-]{43}$/.test(value);

function exact(value: object, keys: string[]): boolean {
  return !!value && typeof value === "object" && Reflect.ownKeys(value).length === keys.length &&
    keys.every((key) => Object.hasOwn(value, key));
}

/** 长度检查先于枚举，拒绝空洞、继承来的项和数组上的额外字段。 */
function list(items: unknown, max: number): boolean {
  if (!Array.isArray(items) || items.length > max || Reflect.ownKeys(items).length !== items.length + 1) return false;
  for (let i = 0; i < items.length; i++) if (!Object.hasOwn(items, i)) return false;
  return true;
}

/** IPC 只收不透明引用。进入异步队列前逐层复制，避免审批范围被后续改动。 */
export function copyCommand(request: TurnReviewCommand): TurnReviewCommand | null {
  if (!request || !id(request.sessionId) || !id(request.messageId)) return null;
  const { sessionId, messageId, action } = request;
  const base = ["sessionId", "messageId", "action"];
  if (action === "answer") {
    return exact(request, [...base, "ticket", "approve"]) && id(request.ticket) && typeof request.approve === "boolean"
      ? { sessionId, messageId, action, ticket: request.ticket, approve: request.approve } : null;
  }
  const { version } = request;
  if (!id(version)) return null;
  if (action === "compare") {
    return exact(request, [...base, "version", "fileId"]) && signed(request.fileId)
      ? { sessionId, messageId, action, version, fileId: request.fileId } : null;
  }
  if (action !== "prepare" && action !== "accept" && action !== "reopen") return null;
  const hasParts = Object.hasOwn(request, "parts");
  if (!exact(request, [...base, "version", "fileIds", ...(hasParts ? ["parts"] : [])]) ||
      !list(request.fileIds, TURN_REVIEW_MAX_FILES)) return null;
  const fileIds = [...request.fileIds];
  const seen = new Set(fileIds);
  if (!fileIds.every(signed) || seen.size !== fileIds.length) return null;
  const parts: TurnReviewPartSelection[] = [];
  if (hasParts) {
    if (!list(request.parts, TURN_REVIEW_MAX_FILES - fileIds.length)) return null;
    for (const part of request.parts!) {
      if (!exact(part, ["fileId", "hunkIds"]) || !signed(part.fileId) || seen.has(part.fileId) ||
          !list(part.hunkIds, TURN_REVIEW_MAX_HUNKS) || !part.hunkIds.length) return null;
      seen.add(part.fileId);
      for (const hunkId of part.hunkIds) {
        if (!signed(hunkId) || seen.has(hunkId)) return null;
        seen.add(hunkId);
      }
      parts.push({ fileId: part.fileId, hunkIds: [...part.hunkIds] });
    }
  }
  return seen.size ? { sessionId, messageId, action, version, fileIds, ...(parts.length && { parts }) } : null;
}

export type RestoreTarget = Entry & {
  expectedHash: string | null;
  restoreHash: string | null;
  refs?: string[];
  hunks?: TurnReviewApprovalFile["hunks"];
};

/** 决定与批准均以此刻的私有清单为准。区块按原始位置排序，不能用客户端顺序或历史 ref 代替。 */
export async function resolveTargets(
  record: StoredTurnReview, store: TurnReviewStore, key: FileKey, selection: TurnReviewSelection,
  action: "accept" | "reopen" | "prepare" | "answer",
): Promise<RestoreTarget[] | null> {
  const { fileIds, parts = [] } = selection;
  const files = selectedFiles(record, [...fileIds, ...parts.map((part) => part.fileId)], key);
  if (!files) return null;
  const targets: RestoreTarget[] = [];
  for (const [index, file] of files.entries()) {
    const part = parts[index - fileIds.length];
    if (!part) {
      if (file.hunkDecisions) {
        if (action !== "reopen" || !file.hunkDecisions.every((entry) => entry.state === "accepted")) return null;
        const original = await projection(store, file);
        if (!original || original.hunks.length !== file.hunkDecisions.length) return null;
      } else if (!!file.accepted !== (action === "reopen")) return null;
      targets.push({ ...file, expectedHash: file.afterHash, restoreHash: file.beforeHash });
      continue;
    }
    if (file.accepted) return null;
    const original = await projection(store, file);
    if (!original) return null;
    const wanted = new Set(part.hunkIds);
    const refs: string[] = [];
    const hunks: NonNullable<TurnReviewApprovalFile["hunks"]> = [];
    for (const [i, hunk] of original.hunks.entries()) {
      if (!wanted.delete(key(file, hunk.ref))) continue;
      const previous = file.hunkDecisions?.find((item) => item.ref === hunk.ref);
      if (action === "reopen" ? previous?.state !== "accepted" : !!previous) return null;
      refs.push(hunk.ref);
      hunks.push({ index: i + 1, line: hunk.newStart });
    }
    if (wanted.size) return null;
    const desired = action === "prepare" || action === "answer"
      ? projectTurnReview(file, original.before, original.after, refs).desired : original.expected;
    targets.push({ ...file, refs, hunks, expectedHash: sha256Bytes(original.expected), restoreHash: sha256Bytes(desired) });
  }
  return targets;
}

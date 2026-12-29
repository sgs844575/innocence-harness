import { MAX_ATTACHMENTS_PER_MESSAGE, MAX_PDF_PAGES } from "@innocenceharness/attachment-runtime";
import { attachmentValidationError } from "@innocenceharness/plugin-attachments";
import type { AttachmentPart, ContentRef } from "../shared/ipc";
import { makeApproval, suspensionReserve, type ApprovalRecord } from "./pendingApprovalFormat";
import {
  check, count, digest, field, fields, HASH, ID, MAX_RECORD_BYTES, ownerFields, UUID,
  type PendingInputRef, type PendingOwner,
} from "./pendingInputStorageFields";

export { check, digest, unavailable, UUID, type PendingInputRef } from "./pendingInputStorageFields";

export interface PendingInputDraft extends PendingOwner {
  background?: true;
  kind: "queue" | "steer";
  text: string;
  attachments: AttachmentPart[];
}

export interface PendingInputRecord extends PendingInputDraft {
  id: string;
  version: string;
  createdAt: number;
  order: number;
  state: "waiting" | "claimed" | "expired";
  targetTurnId?: string;
}

export type PendingEntry = PendingInputRecord | ApprovalRecord;

export interface Manifest {
  sessionId: string;
  sessionCreatedAt: number;
  revision: number;
  lastOrder: number;
  /** 已迁出的接收序号上限。只限制本根内尚未认领的记录，不改变业务版本。 */
  retiredThrough?: number;
  records: PendingEntry[];
}

export const MAX_MANIFEST_BYTES = 4 * 1024 * 1024;
const MAX_TEXT_BYTES = 256 * 1024;
const MAX_RECORDS = 100;
// 满载后也必须能发布所有认领。waiting、claimed、expired 长度相同。
const CLAIM_RESERVE = ',"targetTurnId":""'.length + 128;
const RETIRE_RESERVE = ',"retiredThrough":'.length + String(Number.MAX_SAFE_INTEGER).length;

export function manifestName(sessionId: string): string {
  check(field(sessionId, ID));
  return digest(sessionId) + ".json";
}

function copyContent(ref: ContentRef): ContentRef {
  const { key, mediaType, byteLength, estimatedTokens } = ref;
  check(typeof mediaType === "string" && mediaType.length <= 256 && !/[\x00-\x1f]/.test(mediaType));
  check(count(byteLength) && (estimatedTokens === undefined || count(estimatedTokens)));
  return fields(ref, { key, mediaType, byteLength, estimatedTokens });
}

function copyAttachment(part: AttachmentPart): AttachmentPart {
  const { type, name, source, representations } = part;
  check(type === "attachment" && typeof name === "string" && name.length <= 1024 && !/[\x00-\x1f/\\]/.test(name));
  check(Array.isArray(representations) && representations.length <= MAX_PDF_PAGES);
  return fields(part, {
    type, name, source: copyContent(source),
    representations: Array.from(representations, (rep) => {
      const { kind, page, content } = rep;
      check(page === undefined || (count(page) && page > 0 && page <= MAX_PDF_PAGES));
      return fields(rep, { kind, content: copyContent(content), page });
    }),
  });
}

function draftFields(input: PendingInputDraft): PendingInputDraft {
  const { sessionId, sessionCreatedAt, workspaceRoot, workspaceId, routeId, taskId, turnId } = ownerFields(input);
  const { kind, text, attachments } = input;
  check(input.background === undefined || (input.background === true && !taskId && routeId === "main"));
  check(kind === "queue" || kind === "steer");
  check(typeof text === "string" && Buffer.byteLength(text) <= MAX_TEXT_BYTES);
  check(Array.isArray(attachments) && attachments.length <= MAX_ATTACHMENTS_PER_MESSAGE && (text.trim() || attachments.length));
  const parts = Array.from(attachments, copyAttachment);
  check(!attachmentValidationError({ role: "user", parts }));
  return { sessionId, sessionCreatedAt, workspaceRoot, workspaceId, routeId, taskId,
    ...(input.background && { background: true as const }), turnId, kind, text, attachments: parts };
}

/** 在首次异步操作前只复制白名单内的标量和引用，不写入附件字节、路径或控制参数。 */
export function copyDraft(input: PendingInputDraft): PendingInputDraft {
  return fields(input, draftFields(input));
}

export function copyRef({ sessionId, id, version }: PendingInputRef): PendingInputRef {
  check(field(sessionId, ID) && field(id, UUID) && field(version, HASH));
  return { sessionId, id, version };
}

export function makeRecord(input: Omit<PendingInputRecord, "version">): PendingInputRecord {
  const { id, createdAt, order, state, targetTurnId } = input;
  check(field(id, UUID) && count(createdAt) && count(order) && order > 0);
  if (state === "claimed") check(targetTurnId !== undefined && field(targetTurnId, ID));
  else check((state === "waiting" || state === "expired") && targetTurnId === undefined);
  const record = {
    ...draftFields(input), id, createdAt, order, state, ...(targetTurnId === undefined ? {} : { targetTurnId }),
  };
  const result = { ...record, version: digest(JSON.stringify(record)) };
  check(Buffer.byteLength(JSON.stringify(result)) + reserve(result) <= MAX_RECORD_BYTES);
  return result;
}

function reserve(item: PendingEntry) {
  if (item.state !== "waiting") return 0;
  // 审批挂起后仍须能封存迁出序号。
  return item.kind === "approval" ? RETIRE_RESERVE + suspensionReserve(item) : CLAIM_RESERVE;
}

export function deliverable(value: Manifest, item: PendingEntry) {
  return item.state === "waiting" && item.order > (value.retiredThrough ?? 0);
}

export function expired(item: PendingEntry): PendingEntry {
  return item.kind === "approval"
    ? makeApproval({ ...item, state: "expired", suspended: undefined })
    : makeRecord({ ...item, state: "expired" });
}

export function visible(value: Manifest, item: PendingEntry): PendingEntry {
  return item.state === "waiting" && !deliverable(value, item) ? expired(item) : item;
}

export function encode({ sessionId, sessionCreatedAt, revision, lastOrder, retiredThrough, records }: Manifest): string {
  check(field(sessionId, ID) && count(sessionCreatedAt) && count(lastOrder) && lastOrder > 0);
  check(retiredThrough === undefined || (count(retiredThrough) && retiredThrough > 0 && retiredThrough <= lastOrder));
  check(count(revision) && revision >= lastOrder && records.length <= MAX_RECORDS);
  const ids = new Set<string>();
  const turns = new Set<string>();
  let order = 0;
  for (const item of records) {
    check(item.sessionId === sessionId && item.sessionCreatedAt === sessionCreatedAt);
    const key = item.kind === "approval" ? [item.turnId, item.invocationId, item.callDigest].join(":") : item.turnId;
    check(item.order > order && item.order <= lastOrder && !ids.has(item.id) && !turns.has(key));
    ids.add(item.id);
    turns.add(key);
    order = item.order;
  }
  const payload = { schema: 1, sessionId, sessionCreatedAt, revision, lastOrder, retiredThrough, records };
  const raw = JSON.stringify({ ...payload, version: digest(JSON.stringify(payload)) });
  // 即使版本号进位，也留出未完成项改变状态的空间。
  const required = records.reduce((n, item) => item.order > (retiredThrough ?? 0) ? n + reserve(item) : n, 16);
  check(Buffer.byteLength(raw) + required <= MAX_MANIFEST_BYTES);
  return raw;
}

/** 以固定字段顺序重建并比对原始序列，拒绝重复键、未知字段、错误归属及损坏版本。 */
export function decode(name: string, raw: string): Manifest {
  const { sessionId, sessionCreatedAt, revision, lastOrder, retiredThrough, records } = JSON.parse(raw) as Manifest;
  check(manifestName(sessionId) === name);
  check(Array.isArray(records) && records.length <= MAX_RECORDS);
  const entries = records.map((record) => record.kind === "approval" ? makeApproval(record) : makeRecord(record));
  const result = { sessionId, sessionCreatedAt, revision, lastOrder, retiredThrough, records: entries };
  check(encode(result) === raw);
  return result;
}

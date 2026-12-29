import { createHash } from "node:crypto";
import path from "node:path";
import { MAX_ATTACHMENTS_PER_MESSAGE, MAX_PDF_PAGES } from "@innocenceharness/attachment-runtime";
import { attachmentValidationError } from "@innocenceharness/plugin-attachments";
import type { AttachmentPart, ContentRef } from "../shared/ipc";

export interface PendingInputDraft {
  sessionId: string;
  sessionCreatedAt: number;
  workspaceRoot: string;
  workspaceId: string;
  routeId: string;
  taskId: string;
  background?: true;
  turnId: string;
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

export interface PendingInputRef { sessionId: string; id: string; version: string }

export interface Manifest {
  sessionId: string;
  sessionCreatedAt: number;
  revision: number;
  lastOrder: number;
  /** 已迁出的接收序号上限。只限制本根内尚未认领的记录，不改变业务版本。 */
  retiredThrough?: number;
  records: PendingInputRecord[];
}

export const MAX_MANIFEST_BYTES = 4 * 1024 * 1024;
const MAX_RECORD_BYTES = 512 * 1024;
const MAX_TEXT_BYTES = 256 * 1024;
const MAX_RECORDS = 100;
// 满载后也必须能发布所有认领。waiting、claimed、expired 长度相同。
const CLAIM_RESERVE = ',"targetTurnId":""'.length + 128;
const HASH = /^[a-f0-9]{64}$/;
export const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const ROUTE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const ID = /^[A-Za-z0-9_-]{1,128}$/;
export const digest = (value: string) => createHash("sha256").update(value).digest("hex");
const count = (value: number) => Number.isSafeInteger(value) && value >= 0;
const field = (value: string, pattern: RegExp) => typeof value === "string" && pattern.test(value);

export const unavailable = () => new Error("Pending input unavailable");

export function check(condition: unknown): asserts condition {
  if (!condition) throw unavailable();
}

export function manifestName(sessionId: string): string {
  check(field(sessionId, ID));
  return digest(sessionId) + ".json";
}

function fields<T extends object>(input: object, result: T): T {
  check(!Array.isArray(input) && Object.keys(input).every((key) => Object.hasOwn(result, key)));
  return result;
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
  const { sessionId, sessionCreatedAt, workspaceRoot, workspaceId, routeId, taskId, turnId, kind, text, attachments } = input;
  check(field(sessionId, ID) && count(sessionCreatedAt) && field(turnId, ID));
  check(field(routeId, ROUTE) && (taskId === "" || field(taskId, ROUTE)));
  check(input.background === undefined || (input.background === true && !taskId && routeId === "main"));
  check(workspaceId === "" || field(workspaceId, HASH));
  check(typeof workspaceRoot === "string" && workspaceRoot.length <= 32768 && !/[\x00-\x1f]/.test(workspaceRoot));
  check(workspaceRoot ? path.isAbsolute(workspaceRoot) && path.normalize(workspaceRoot) === workspaceRoot : !workspaceId);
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

const reserve = (item: PendingInputRecord) => item.state === "waiting" ? CLAIM_RESERVE : 0;

export function deliverable(value: Manifest, item: PendingInputRecord) {
  return item.state === "waiting" && item.order > (value.retiredThrough ?? 0);
}

export function visible(value: Manifest, item: PendingInputRecord): PendingInputRecord {
  return item.state === "waiting" && !deliverable(value, item) ? makeRecord({ ...item, state: "expired" }) : item;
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
    check(item.order > order && item.order <= lastOrder && !ids.has(item.id) && !turns.has(item.turnId));
    ids.add(item.id);
    turns.add(item.turnId);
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
  const result = { sessionId, sessionCreatedAt, revision, lastOrder, retiredThrough, records: records.map(makeRecord) };
  check(encode(result) === raw);
  return result;
}

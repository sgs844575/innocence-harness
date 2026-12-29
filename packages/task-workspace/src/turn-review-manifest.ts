import path from "node:path";
import { createCheckpoint, type Checkpoint, type FileSnapshotRef } from "@innocenceharness/task-core";
import { sha256Bytes } from "./content-store.ts";
import { looksBinary, resolveWorkspaceFile } from "./scanner.ts";
import { sha256Hex } from "./workspace-lock.ts";
import {
  TURN_REVIEW_MAX_FILE_BYTES, TURN_REVIEW_MAX_FILES, TURN_REVIEW_MAX_HUNKS, TURN_REVIEW_MAX_TURN_BYTES,
  type StoredTurnReview, type TurnReviewFile, type TurnReviewIdentity, type TurnReviewIssue, type TurnReviewLimits,
  type TurnReviewRecord, type TurnReviewScope, type TurnReviewSource,
} from "./turn-review-types.ts";

export const LIMITS: TurnReviewLimits = {
  maxFiles: TURN_REVIEW_MAX_FILES, maxFileBytes: TURN_REVIEW_MAX_FILE_BYTES, maxTurnBytes: TURN_REVIEW_MAX_TURN_BYTES,
  maxSnapshots: 100, maxExpired: 100, maxObjectBytes: 128 * 1024 * 1024,
};

export function requireValid(value: unknown): asserts value {
  if (!value) throw new Error("Invalid turn review");
}

export function limitsOf(options: Partial<TurnReviewLimits>): TurnReviewLimits {
  const limits = { ...LIMITS, ...options };
  for (const key of Object.keys(LIMITS) as (keyof TurnReviewLimits)[]) {
    requireValid(Number.isSafeInteger(limits[key]) && limits[key] <= LIMITS[key] &&
      limits[key] >= (key === "maxExpired" ? 0 : 1));
  }
  return limits;
}

/** 沿用检查点的原始文件引用。只增加终值、字节长度和可核实的写入种类。 */
export interface ReviewEntry extends FileSnapshotRef, Pick<TurnReviewFile, "accepted" | "hunkDecisions" | "restoration"> {
  sources: TurnReviewSource[];
  afterHash: string | null;
  beforeBytes: number;
  afterBytes: number;
}

export interface ReviewCheckpoint extends Checkpoint {
  schema: 1;
  workspaceRoot: string;
  sequence: number;
  expired: boolean;
  files: ReviewEntry[];
  issues: TurnReviewIssue[];
  previousVersion?: string;
  version: string;
}

export const MAX_MANIFEST_BYTES = 1024 * 1024;

const issues: TurnReviewIssue[] = ["unverified", "ignored", "limit", "interrupted", "changed", "storage"];

function unique<T>(values: T[], allowed: T[]): T[] {
  requireValid(Array.isArray(values) && values.every((item) => allowed.includes(item)));
  return [...new Set(values)];
}

export function validHash(hash: unknown): hash is string {
  return typeof hash === "string" && /^[a-f0-9]{64}$/.test(hash);
}

export function checkId(id: string): void {
  requireValid(typeof id === "string" && id.trim() && id.length <= 1024 && !/[\x00-\x1f\x7f]/.test(id));
}

export function checkpointKey({ sessionId, routeId, turnId }: TurnReviewIdentity): string {
  [sessionId, routeId, turnId].forEach(checkId);
  return sha256Hex(JSON.stringify([sessionId, routeId, turnId]));
}

export function rootOf(root: string): string {
  requireValid(typeof root === "string" && root.length <= 32_768 && path.isAbsolute(root) && !root.includes("\0"));
  resolveWorkspaceFile(root, "file");
  return path.resolve(root);
}

function checkPath(root: string, file: string, seen: Set<string>): void {
  requireValid(typeof file === "string" && !/[:\x00-\x1f\x7f]/.test(file));
  resolveWorkspaceFile(root, file);
  for (const part of file.split("/")) {
    requireValid(!/[. ]$/.test(part) && !/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part));
  }
  const key = process.platform === "win32" ? file.toLowerCase() : file;
  requireValid(!seen.has(key));
  seen.add(key);
}

function manifest(
  scope: TurnReviewScope, sequence: number, files: ReviewEntry[], problems: TurnReviewIssue[], expired = false,
  previousVersion?: string,
): ReviewCheckpoint {
  const header = createCheckpoint({
    checkpointId: checkpointKey(scope), taskId: scope.sessionId, routeId: scope.routeId, turnId: scope.turnId,
  });
  const payload = {
    ...header, schema: 1 as const, workspaceRoot: rootOf(scope.workspaceRoot), sequence, expired, files,
    issues: unique(problems, issues),
    ...(previousVersion && { previousVersion }),
  };
  return { ...payload, version: sha256Hex(JSON.stringify(payload)) };
}

export function publicFile(file: ReviewEntry): TurnReviewFile {
  const { path, sources, hash, afterHash, accepted, hunkDecisions, restoration } = file;
  return {
    path, sources, beforeHash: hash, afterHash, ...(accepted && { accepted }),
    ...(hunkDecisions && { hunkDecisions }), ...(restoration && { restoration }),
  };
}

export function publicReview(snapshot: ReviewCheckpoint): StoredTurnReview {
  return {
    sessionId: snapshot.taskId, routeId: snapshot.routeId, turnId: snapshot.turnId, workspaceRoot: snapshot.workspaceRoot,
    version: snapshot.version, issues: snapshot.issues,
    files: snapshot.files.map(publicFile),
  };
}

export function expire(snapshot: ReviewCheckpoint): ReviewCheckpoint {
  return manifest(publicReview(snapshot), snapshot.sequence, [], ["limit"], true);
}

/** 包含前一版本，即使重新审查后回到相同的状态，旧引用仍然失效。旧清单不需要补写。 */
export function revised(snapshot: ReviewCheckpoint, files: ReviewEntry[]): ReviewCheckpoint {
  const next = manifest(publicReview(snapshot), snapshot.sequence, files, snapshot.issues, false, snapshot.version);
  // 在任何文件操作之前确认最终决定也能完整发布。
  requireValid(Buffer.byteLength(JSON.stringify(next, null, 2)) <= MAX_MANIFEST_BYTES);
  return next;
}

export function prepare(record: TurnReviewRecord, limits: TurnReviewLimits) {
  const scope = {
    sessionId: record.sessionId, routeId: record.routeId, turnId: record.turnId, workspaceRoot: rootOf(record.workspaceRoot),
  };
  const id = checkpointKey(scope);
  const problems = new Set(unique(record.issues, issues));
  const seen = new Set<string>();
  const files: ReviewEntry[] = [];
  const objects = new Map<string, Uint8Array>();
  let total = 0;
  function object(bytes: Uint8Array | null): string | null {
    if (bytes === null) return null;
    const copy = Buffer.from(bytes);
    const hash = sha256Bytes(copy);
    const old = objects.get(hash);
    if (old) requireValid(copy.equals(old));
    else objects.set(hash, copy);
    return hash;
  }
  requireValid(Array.isArray(record.files));
  if (record.files.length > limits.maxFiles) problems.add("limit");
  for (const file of record.files.slice(0, limits.maxFiles)) {
    checkPath(scope.workspaceRoot, file.path, seen);
    const sources = unique<TurnReviewSource>(file.sources, ["write", "edit"]);
    requireValid(sources.length);
    const { before, after } = file;
    requireValid((before === null || before instanceof Uint8Array) && (after === null || after instanceof Uint8Array));
    const beforeBytes = before?.byteLength ?? 0;
    const afterBytes = after?.byteLength ?? 0;
    if (Math.max(beforeBytes, afterBytes) > limits.maxFileBytes || total + beforeBytes + afterBytes > limits.maxTurnBytes) {
      problems.add("limit");
      continue;
    }
    if (before === after || (before && after && Buffer.compare(before, after) === 0)) continue;
    total += beforeBytes + afterBytes;
    files.push({
      path: file.path, exists: before !== null, hash: object(before), mode: null, binary: before !== null && looksBinary(before),
      sources, afterHash: object(after), beforeBytes, afterBytes,
    });
  }
  return { id, objects, snapshot: (sequence: number) => manifest(scope, sequence, files, [...problems]) };
}

function checkedSize(hash: string | null, bytes: number): number {
  requireValid(hash === null ? bytes === 0 : validHash(hash));
  requireValid(Number.isSafeInteger(bytes) && bytes >= 0 && bytes <= LIMITS.maxFileBytes);
  return bytes;
}

function checkedState(file: ReviewEntry, previousVersion?: string) {
  const { restoration, accepted, hunkDecisions } = file;
  requireValid(restoration === undefined || restoration === "restored" || restoration === "uncertain");
  if (accepted !== undefined) {
    requireValid(previousVersion && accepted === true && restoration === undefined && hunkDecisions === undefined);
    return { accepted };
  }
  if (hunkDecisions === undefined) return restoration ? { restoration } : {};
  requireValid(previousVersion && file.hash && file.afterHash && !file.binary && file.beforeBytes && file.afterBytes);
  requireValid(restoration !== "restored" && Array.isArray(hunkDecisions) && hunkDecisions.length > 0 &&
    hunkDecisions.length <= TURN_REVIEW_MAX_HUNKS);
  const seen = new Set<string>();
  const decisions = hunkDecisions.map(({ ref, state }) => {
    requireValid(validHash(ref) && !seen.has(ref) && (state === "accepted" || state === "restored"));
    seen.add(ref);
    return { ref, state };
  });
  return { hunkDecisions: decisions, ...(restoration && { restoration }) };
}

/** 每次读取重建规范的清单，拒绝额外字段、冲突标识、错误长度和重复路径。 */
export function validateCheckpoint(raw: Checkpoint, id: string, sessionId: string): ReviewCheckpoint {
  const data = raw as ReviewCheckpoint;
  requireValid(data.previousVersion === undefined || (!data.expired && validHash(data.previousVersion)));
  requireValid(data.checkpointId === id && data.taskId === sessionId && Number.isSafeInteger(data.sequence) && data.sequence > 0);
  requireValid(Array.isArray(data.files) && data.files.length <= LIMITS.maxFiles && typeof data.expired === "boolean");
  const root = rootOf(data.workspaceRoot);
  const seen = new Set<string>();
  let size = 0;
  const files = data.files.map((file) => {
    checkPath(root, file.path, seen);
    const sources = unique<TurnReviewSource>(file.sources, ["write", "edit"]);
    requireValid(sources.length && file.hash !== file.afterHash && typeof file.binary === "boolean");
    size += checkedSize(file.hash, file.beforeBytes) + checkedSize(file.afterHash, file.afterBytes);
    requireValid(size <= LIMITS.maxTurnBytes);
    return {
      path: file.path, exists: file.hash !== null, hash: file.hash, mode: null, binary: file.binary,
      sources, afterHash: file.afterHash, beforeBytes: file.beforeBytes, afterBytes: file.afterBytes,
      ...checkedState(file, data.previousVersion),
    };
  });
  const scope = { sessionId, routeId: data.routeId, turnId: data.turnId, workspaceRoot: root };
  const snapshot = manifest(scope, data.sequence, files, data.issues, data.expired, data.previousVersion);
  requireValid(JSON.stringify(snapshot) === JSON.stringify(raw));
  if (data.expired) requireValid(!files.length && data.issues.length === 1 && data.issues[0] === "limit");
  return snapshot;
}

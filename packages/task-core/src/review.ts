import { createHash } from "node:crypto";
import type { Hunk } from "./model";
import type { TaskFilePatch } from "./command-ports";

const emptyHash = createHash("sha256").digest("hex");
function emptyFileChange(before: string | null, after: string | null) {
  return (before === null && after === emptyHash) || (after === null && before === emptyHash);
}

export interface HunkFingerprintInput {
  path: string;
  before: string;
  after: string;
  context: string[];
  fileChange?: Hunk["fileChange"];
  location?: Hunk["location"];
}

/** Normalizes line endings and trailing newlines of hunk content. */
function normalizeContent(value: string): string {
  return value.replace(/\r\n?/g, "\n").replace(/\n+$/, "");
}

/** Normalizes a context anchor line: line endings plus trailing whitespace. */
function normalizeContextLine(line: string): string {
  return line.replace(/\r\n?/g, "\n").replace(/\s+$/g, "");
}

function normalizeContext(context: string[]): string[] {
  const lines = context.map(normalizeContextLine);
  while (lines.length > 0 && lines[lines.length - 1] === "") {
    lines.pop();
  }
  return lines;
}

/**
 * 检查点中的位置和原始字节唯一确定一个区块。前面的独立编辑会移动工作区偏移，
 * 但不应影响它的身份。无定位信息的展示区块沿用原有规范化指纹。
 */
export function fingerprintHunk(input: HunkFingerprintInput): string {
  if (input.fileChange) {
    const { beforeHash, afterHash } = input.fileChange;
    // 早期空文件新增和删除已有精确字节指纹。只在两侧状态可证相同时沿用决定。
    const identity = emptyFileChange(beforeHash, afterHash)
      ? [input.path, beforeHash, 0, afterHash !== null, "", ""]
      : ["whole-file", input.path, beforeHash, afterHash];
    return createHash("sha256").update(JSON.stringify(identity), "utf8").digest("hex");
  }
  if (input.location) {
    const { baseHash, beforeOffset, afterExists, encoding } = input.location;
    // 撤回别处的非法字节可能改变整份文件的解码方式，区块只按原始字节识别。
    const bytes = (text: string) => Buffer.from(text, encoding).toString("base64");
    const identity = [input.path, baseHash, beforeOffset, afterExists, bytes(input.before), bytes(input.after)];
    return createHash("sha256").update(JSON.stringify(identity), "utf8").digest("hex");
  }
  const canonical = JSON.stringify({
    after: normalizeContent(input.after),
    before: normalizeContent(input.before),
    context: normalizeContext(input.context),
    path: input.path,
  });
  return createHash("sha256").update(canonical, "utf8").digest("hex");
}

/** 补丁层只产生真实的行差异。无行可选时，决策覆盖整个文件，不把内容拼成假文本。 */
export function reviewItems(patch: TaskFilePatch): Hunk[] {
  const { path, before, after, binary, textLimitExceeded } = patch;
  const empty = emptyFileChange(before.hash, after.hash);
  if (!empty && !binary && !textLimitExceeded && patch.hunks.length) return patch.hunks;
  const fileChange: NonNullable<Hunk["fileChange"]> = {
    reason: binary ? "binary" : textLimitExceeded ? "large" : empty ? "empty" : "no-text",
    beforeHash: before.hash, afterHash: after.hash,
  };
  const item = { path, before: "", after: "", context: [], fileChange };
  return [{ ...item, status: "pending", ref: fingerprintHunk(item) }];
}

/**
 * Carries review statuses from a previous hunk list onto the next one.
 * A next hunk inherits its predecessor's status ONLY on an exact
 * fingerprint match (same path, normalized patch and context anchors):
 *
 * - no predecessor (new hunk / changed content / context overlap) -> pending,
 *   except an incoming `conflict` is preserved (migration never downgrades
 *   a conflict to pending)
 * - predecessor `restored` and the hunk re-appears              -> pending
 * - predecessor `conflict` on exact match                        -> conflict
 *   (migration never leaves `conflict`; only an explicit
 *   conflict-resolution event processed by the reducer may)
 * - otherwise the previous status is inherited.
 *
 * Pure: returns new hunk objects and mutates neither side.
 */
export function migrateReviewStatuses(previous: Hunk[], next: Hunk[]): Hunk[] {
  const previousByFingerprint = new Map<string, Hunk>();
  for (const hunk of previous) {
    previousByFingerprint.set(fingerprintHunk(hunk), hunk);
  }
  return next.map((hunk) => {
    const predecessor = previousByFingerprint.get(fingerprintHunk(hunk));
    if (predecessor === undefined) {
      return { ...hunk, status: hunk.status === "conflict" ? "conflict" : "pending" };
    }
    if (predecessor.status === "restored") {
      return { ...hunk, status: "pending" };
    }
    if (predecessor.status === "conflict") {
      return { ...hunk, status: "conflict" };
    }
    return { ...hunk, status: predecessor.status };
  });
}

import { diffLines } from "diff";
import { fingerprintHunk } from "@innocenceharness/task-core";
import { sha256Bytes } from "./content-store.ts";
import { HUNK_CONTEXT_LINES } from "./hunks.ts";
import { requireValid } from "./turn-review-manifest.ts";
import { TURN_REVIEW_MAX_HUNKS, type TurnReviewDiff, type TurnReviewFile, type TurnReviewHunk } from "./turn-review-types.ts";

const MAX_TEXT_BYTES = 256 * 1024;
const MAX_LINES = 32_768;
const MAX_EDITS = 256;
const MAX_SINGLE_SIDE_LINES = 2_048;
const MAX_RESPONSE_BYTES = 512 * 1024;
type Position = { beforeOffset: number; afterOffset: number };

function text(bytes: Uint8Array | null): string {
  // ignoreBOM 保留字节顺序标记，确保重新编码后位置与原字节一致。
  return bytes ? new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes) : "";
}

function lines(value: string): string[] {
  const items = value.split(/\r?\n/);
  if (items.at(-1) === "") items.pop();
  return items;
}

/** 只使用已保存的原始字节。编辑距离、区块或传输体积超限时整体退回文件摘要。 */
export function turnReviewDiff(path: string, before: Uint8Array | null, after: Uint8Array | null): TurnReviewDiff {
  return compare(path, before, after);
}

function compare(
  path: string, before: Uint8Array | null, after: Uint8Array | null, positions?: Position[],
): TurnReviewDiff {
  const large: TurnReviewDiff = { kind: "large", hunks: [] };
  const binary: TurnReviewDiff = { kind: "binary", hunks: [] };
  if ((before?.byteLength ?? 0) + (after?.byteLength ?? 0) > MAX_TEXT_BYTES) return large;
  let oldText: string;
  let newText: string;
  try {
    oldText = text(before);
    newText = text(after);
  } catch {
    return binary;
  }
  const controls = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/;
  if (controls.test(oldText) || controls.test(newText)) return binary;
  if (oldText === newText) return { kind: "empty", hunks: [] };
  if (lines(oldText).length + lines(newText).length > MAX_LINES) return large;

  // 两侧都有内容时，编辑距离会二次放大比较成本；单侧增删可保留更多正文。
  const maxEditLength = oldText && newText ? MAX_EDITS : MAX_SINGLE_SIDE_LINES;
  const parts = diffLines(oldText, newText, { maxEditLength });
  if (!parts) return large;
  const baseHash = before === null ? null : sha256Bytes(before);
  const hunks: TurnReviewHunk[] = [];
  let oldLine = 1;
  let newLine = 1;
  let beforeOffset = 0;
  let afterOffset = 0;
  let previous: string[] = [];
  for (let i = 0; i < parts.length;) {
    const part = parts[i];
    if (!part.added && !part.removed) {
      previous = lines(part.value).slice(-HUNK_CONTEXT_LINES);
      oldLine += part.count;
      newLine += part.count;
      beforeOffset += Buffer.byteLength(part.value);
      afterOffset += Buffer.byteLength(part.value);
      i++;
      continue;
    }
    if (hunks.length >= TURN_REVIEW_MAX_HUNKS) return large;
    const oldStart = oldLine;
    const newStart = newLine;
    let removed = "";
    let added = "";
    while (i < parts.length && (parts[i].removed || parts[i].added)) {
      const change = parts[i++];
      if (change.removed) {
        removed += change.value;
        oldLine += change.count;
      } else {
        added += change.value;
        newLine += change.count;
      }
    }
    const context = [...previous, ...lines(parts[i]?.value ?? "").slice(0, HUNK_CONTEXT_LINES)];
    const ref = fingerprintHunk({
      path, before: removed, after: added, context,
      location: { baseHash, beforeOffset, afterOffset, afterExists: after !== null },
    });
    positions?.push({ beforeOffset, afterOffset });
    hunks.push({ ref, before: removed, after: added, context, oldStart, newStart });
    beforeOffset += Buffer.byteLength(removed);
    afterOffset += Buffer.byteLength(added);
  }
  const result: TurnReviewDiff = { kind: "text", hunks };
  return Buffer.byteLength(JSON.stringify(result)) > MAX_RESPONSE_BYTES ? large : result;
}

/** 仅从可信的两侧原始字节重建。沿用历史区块的精确位置，不在后续文件里搜索相同文本。 */
export function projectTurnReview(
  file: TurnReviewFile, before: Uint8Array, after: Uint8Array, refs: readonly string[] = [],
): { expected: Uint8Array; desired: Uint8Array; hunks: TurnReviewHunk[] } {
  requireValid(file && file.accepted === undefined && file.restoration === undefined);
  requireValid(before instanceof Uint8Array && after instanceof Uint8Array && before.byteLength > 0 &&
    after.byteLength > 0 && before.byteLength + after.byteLength <= MAX_TEXT_BYTES);
  requireValid(sha256Bytes(before) === file.beforeHash && sha256Bytes(after) === file.afterHash);
  const positions: Position[] = [];
  const { hunks } = compare(file.path, before, after, positions);
  const pending = new Set(hunks.map((hunk) => hunk.ref));
  requireValid(hunks.length >= 2 && pending.size === hunks.length && positions.length === hunks.length);
  const restored = new Set<string>();
  if (file.hunkDecisions !== undefined) {
    requireValid(Array.isArray(file.hunkDecisions) && file.hunkDecisions.length && file.hunkDecisions.length <= hunks.length);
    for (const decision of file.hunkDecisions) {
      requireValid(decision && pending.delete(decision.ref) && (decision.state === "restored" || decision.state === "accepted"));
      if (decision.state === "restored") restored.add(decision.ref);
    }
  }
  requireValid(Array.isArray(refs) && refs.length <= pending.size);
  for (const ref of refs) requireValid(pending.delete(ref));
  const selected = new Set(refs);
  let oldEnd = 0;
  let newEnd = 0;
  const expected: Uint8Array[] = [];
  const desired: Uint8Array[] = [];
  for (const [i, hunk] of hunks.entries()) {
    const { beforeOffset, afterOffset } = positions[i];
    requireValid(beforeOffset >= oldEnd && afterOffset >= newEnd);
    const gap = after.subarray(newEnd, afterOffset);
    requireValid(Buffer.compare(gap, before.subarray(oldEnd, beforeOffset)) === 0);
    const removed = Buffer.from(hunk.before, "utf8");
    const added = Buffer.from(hunk.after, "utf8");
    oldEnd = beforeOffset + removed.length;
    newEnd = afterOffset + added.length;
    requireValid(removed.equals(before.subarray(beforeOffset, oldEnd)) && added.equals(after.subarray(afterOffset, newEnd)));
    const current = restored.has(hunk.ref) ? removed : added;
    expected.push(gap, current);
    desired.push(gap, selected.has(hunk.ref) ? removed : current);
  }
  const tail = after.subarray(newEnd);
  requireValid(Buffer.compare(tail, before.subarray(oldEnd)) === 0);
  const from = Buffer.concat([...expected, tail]);
  const to = Buffer.concat([...desired, tail]);
  requireValid(!refs.length || !from.equals(to));
  return { expected: from, desired: to, hunks };
}

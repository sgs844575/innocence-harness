import { diffLines } from "diff";
import { fingerprintHunk } from "@innocenceharness/task-core";
import { sha256Bytes } from "./content-store.ts";
import { HUNK_CONTEXT_LINES } from "./hunks.ts";
import type { TurnReviewDiff, TurnReviewHunk } from "./turn-review-types.ts";

const MAX_TEXT_BYTES = 256 * 1024;
const MAX_LINES = 32_768;
const MAX_EDITS = 256;
const MAX_SINGLE_SIDE_LINES = 2_048;
const MAX_HUNKS = 128;
const MAX_RESPONSE_BYTES = 512 * 1024;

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
    if (hunks.length >= MAX_HUNKS) return large;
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
    hunks.push({ ref, before: removed, after: added, context, oldStart, newStart });
    beforeOffset += Buffer.byteLength(removed);
    afterOffset += Buffer.byteLength(added);
  }
  const result: TurnReviewDiff = { kind: "text", hunks };
  return Buffer.byteLength(JSON.stringify(result)) > MAX_RESPONSE_BYTES ? large : result;
}

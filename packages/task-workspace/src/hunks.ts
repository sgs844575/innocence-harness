/**
 * Line-level hunks for text patches.
 *
 * Hunk refs are ALWAYS produced by task-core's fingerprintHunk — the
 * fingerprint algorithm is never duplicated here. Checkpoint diffs also
 * carry exact byte offsets for reversing just the selected change.
 */
import { diffLines } from "diff";
import { fingerprintHunk, type Hunk } from "@innocenceharness/task-core";

/** Unchanged anchor lines recorded before/after each change. */
export const HUNK_CONTEXT_LINES = 3;

function toLines(value: string): string[] {
  const lines = value.split("\n");
  if (lines.length > 0 && lines[lines.length - 1] === "") {
    lines.pop();
  }
  return lines;
}

interface HunkGroup {
  before: string;
  after: string;
  preContext: string[];
  postContext: string[];
  location?: Hunk["location"];
}

/**
 * Builds one hunk per maximal run of changed lines. `before` is the joined
 * removed text, `after` the joined added text, `context` the surrounding
 * unchanged anchor lines (up to HUNK_CONTEXT_LINES on each side). New files
 * produce a single hunk with before === "".
 */
export function buildTextHunks(
  filePath: string,
  beforeText: string,
  afterText: string,
  checkpoint?: Omit<NonNullable<Hunk["location"]>, "beforeOffset" | "afterOffset">,
): Hunk[] {
  const parts = diffLines(beforeText, afterText);
  const groups: HunkGroup[] = [];
  let open: HunkGroup | null = null;
  let equalWindow: string[] = [];
  let beforeOffset = 0;
  let afterOffset = 0;

  for (const part of parts) {
    if (part.added || part.removed) {
      if (open === null) {
        open = {
          before: "", after: "", preContext: [...equalWindow], postContext: [],
          ...(checkpoint && { location: { ...checkpoint, beforeOffset, afterOffset } }),
        };
      }
      if (part.removed) {
        open.before += part.value;
      }
      if (part.added) {
        open.after += part.value;
      }
      equalWindow = [];
    } else {
      const lines = toLines(part.value);
      if (open !== null && lines.length > 0) {
        open.postContext = lines.slice(0, HUNK_CONTEXT_LINES);
        groups.push(open);
        open = null;
      }
      equalWindow = [...equalWindow, ...lines].slice(-HUNK_CONTEXT_LINES);
    }
    const size = Buffer.byteLength(part.value, checkpoint?.encoding);
    if (!part.added) beforeOffset += size;
    if (!part.removed) afterOffset += size;
  }
  if (open !== null) {
    groups.push(open);
  }
  // 新建或删除空文件没有增删行，但仍然是一个可单独撤回的文件变更。
  if (checkpoint && !groups.length && (checkpoint.baseHash !== null) !== checkpoint.afterExists) {
    groups.push({
      before: "", after: "", preContext: [], postContext: [],
      location: { ...checkpoint, beforeOffset: 0, afterOffset: 0 },
    });
  }

  return groups.map((group) => {
    const context = [...group.preContext, ...group.postContext];
    const change = {
      path: filePath,
      before: group.before,
      after: group.after,
      context,
      ...(group.location && { location: group.location }),
    };
    return { ...change, ref: fingerprintHunk(change), status: "pending" } satisfies Hunk;
  });
}

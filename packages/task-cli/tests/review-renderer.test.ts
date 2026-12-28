import { describe, expect, it } from "vitest";
import type { Hunk, TaskFilePatch } from "@innocenceharness/task-core";
import { renderChanges, renderHunks } from "../src/review-renderer";

const before = "a".repeat(64);
const after = "b".repeat(64);
const ref = "c".repeat(64);

function filePatch(fileChange: NonNullable<Hunk["fileChange"]>): TaskFilePatch {
  const path = "folder/item";
  const binary = fileChange.reason === "binary";
  const snapshot = (hash: string | null) => ({
    path, binary, hash, exists: hash !== null, mode: hash === null ? null : 0o100644,
  });
  return {
    path, binary, before: snapshot(fileChange.beforeHash), after: snapshot(fileChange.afterHash),
    // 即使注入端口错误地带上内容，整文件审查也只能展示摘要。
    hunks: [{
      ref, path, fileChange, status: "accepted",
      before: "private-before", after: "private-after", context: ["private-context"],
    }],
  };
}

describe("整文件审查输出", () => {
  it.each([
    ["binary", "modified", before, after],
    ["large", "added", null, after],
    ["empty", "deleted", before, null],
    ["no-text", "modified", before, after],
  ] as const)("展示 %s 的操作、完整哈希和决策引用，不输出文件内容", (reason, operation, beforeHash, afterHash) => {
    const patch = filePatch({ reason, beforeHash, afterHash });
    const summary = renderChanges([patch]);
    const decisions = renderHunks(patch.hunks);
    expect(summary).toEqual([{ kind: "change", text: expect.stringContaining(`whole-file ${operation}`) }]);
    expect(summary[0]!.text).toContain(reason);
    expect(decisions).toEqual([{ kind: "hunk", text: expect.stringContaining(`folder/item  [accepted]`) }]);
    const text = decisions[0]!.text;
    expect(text).toContain(`whole-file ${operation}`);
    expect(text).toContain(reason);
    expect(text).toContain(`${beforeHash ?? "-"} -> ${afterHash ?? "-"}`);
    expect(text).toContain(`ref ${ref}`);
    expect(JSON.stringify([...summary, ...decisions])).not.toContain("private");
  });

  it("行级审查继续显示内容和短引用", () => {
    const hunk: Hunk = { ref, path: "a.txt", status: "pending", before: "one\n", after: "two\n", context: [] };
    expect(renderHunks([hunk])).toEqual([
      { kind: "hunk", text: `a.txt  [pending]  ref ${ref.slice(0, 12)}` },
      { kind: "hunk", text: "  - one" },
      { kind: "hunk", text: "  + two" },
    ]);
  });
});

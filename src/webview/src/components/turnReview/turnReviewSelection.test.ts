import { describe, expect, it } from "vitest";
import type { TurnReviewApprovalFile, TurnReviewFile, TurnReviewHunk } from "../../../../shared/turnReviewIpc";
import { matchesApproval, reopenSelection, reviewSelection, selectable, toggleTarget } from "./turnReviewSelection";

const first: TurnReviewHunk = { id: "h1", ref: "old", oldStart: 1, newStart: 1, before: "a", after: "A", context: [] };
const second = { ...first, id: "h2", ref: "other", oldStart: 12, newStart: 13 };
const file: TurnReviewFile = {
  id: "f", status: "pending", kind: "text", path: "src/a", change: "modified", sources: ["edit"], hunks: [first, second],
};

describe("审查范围与审批核对", () => {
  it("跨文件与区块的标识不做拼接或拆分，同名历史引用也不能代替选择", () => {
    const other = { ...file, id: "f/h1", path: "src/b", hunks: [{ ...first }, { ...second }] };
    const chosen = toggleTarget(toggleTarget(new Set(), file, first), other);
    const result = reviewSelection([file, other], chosen, () => true);
    expect(result.valid).toBe(true);
    expect(result.request).toEqual({ fileIds: ["f/h1"], parts: [{ fileId: "f", hunkIds: ["h1"] }] });
    expect(reviewSelection([other], chosen, () => true).valid).toBe(false);
    expect(selectable(other, first)).toBe(false);
  });

  it.each<Partial<TurnReviewFile>>([
    { id: undefined }, { status: "unavailable" }, { status: "restored" }, { change: "created" }, { change: "deleted" },
    { kind: "binary" }, { kind: "empty" }, { kind: "large" }, { hunks: [first] },
  ])("只有含可操作标识的多区块文本修改可选 %j", (change) => {
    expect(selectable({ ...file, ...change }, first)).toBe(false);
  });

  it("已处理的区块不能重复选择，只有仍有操作引用的已接受区块可重新审查", () => {
    const done = { ...first, status: "accepted" as const };
    const item = { ...file, hunks: [done, second] };
    expect(selectable(item)).toBe(false);
    expect(selectable(item, done)).toBe(false);
    expect(selectable(item, second)).toBe(true);
    expect(reopenSelection(item)).toBeUndefined();
    expect(reopenSelection(item, done)).toEqual({ fileIds: [], parts: [{ fileId: "f", hunkIds: ["h1"] }] });
    expect(reopenSelection(item, second)).toBeUndefined();
  });

  it("整选审批不能被替换为区块，空缺或重复的文件项不能放行", () => {
    const a = { path: "src/a", change: file.change };
    const b = { path: "src/b", change: file.change };
    const check = (files: TurnReviewApprovalFile[]) => matchesApproval({
      state: "approval", ticket: "one", workspaceRoot: "project", files,
    }, [a, b]);
    expect(check([a, b])).toBe(true);
    expect(check([a, { ...b, hunks: [{ index: 1, line: 1 }] }])).toBe(false);
    expect(check([a, a])).toBe(false);
    expect(check(new Array(2))).toBe(false);
  });
});

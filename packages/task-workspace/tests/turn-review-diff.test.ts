import { describe, expect, it } from "vitest";
import { turnReviewDiff } from "../src/index.ts";

const bytes = (s: string) => Buffer.from(s, "utf8");
const diff = (before: string | null, after: string | null) =>
  turnReviewDiff("src/例.ts", before === null ? null : bytes(before), after === null ? null : bytes(after));

describe("普通会话的按轮净差异", () => {
  it("保留字节顺序标记、混合换行和末行，起始行区分增删造成的偏移", () => {
    const before = "\uFEFF旧\r\none\nA\r\nB\n尾";
    const after = "\uFEFF新\nextra\r\none\nA\r\nB\n尾\n";
    const result = diff(before, after);
    expect(result.kind).toBe("text");
    expect(result.hunks).toHaveLength(2);
    expect(result.hunks[0]).toMatchObject({
      oldStart: 1, newStart: 1, before: "\uFEFF旧\r\n", after: "\uFEFF新\nextra\r\n", context: ["one", "A", "B"],
    });
    expect(result.hunks[1]).toMatchObject({ oldStart: 5, newStart: 6, before: "尾", after: "尾\n" });
    expect(diff(before, after)).toEqual(result);
  });

  it("内容相同的两个区块按原始位置区分，路径和原始字节也影响引用", () => {
    const old = "same\nold\nsame\nold\nsame\n";
    const next = old.replaceAll("old", "new");
    const { hunks } = diff(old, next);
    expect(hunks).toHaveLength(2);
    expect(hunks[0].ref).not.toBe(hunks[1].ref);
    expect(hunks[0].ref).not.toBe(turnReviewDiff("other", bytes(old), bytes(next)).hunks[0].ref);
    expect(hunks[0].ref).not.toBe(diff(old, next.replace("new\n", "new\r\n")).hunks[0].ref);
    expect(hunks[1]).toMatchObject({ oldStart: 4, newStart: 4, before: "old\n", after: "new\n" });
  });

  it("新建和删除文件保持实际正文，空文件不构造伪区块", () => {
    expect(diff(null, "a\nb").hunks[0]).toMatchObject({ before: "", after: "a\nb", oldStart: 1, newStart: 1 });
    expect(diff("a\nb", null).hunks[0]).toMatchObject({ before: "a\nb", after: "", oldStart: 1, newStart: 1 });
    for (const result of [diff(null, ""), diff("", null), diff("abc", "abc")]) {
      expect(result).toEqual({ kind: "empty", hunks: [] });
    }
  });

  it("非文本、非法编码、后段零字节均不返回可撤销区块", () => {
    for (const data of [bytes("\u0001"), new Uint8Array([0xff]), bytes("v".repeat(9000) + "\0")]) {
      expect(turnReviewDiff("data", null, data)).toEqual({ kind: "binary", hunks: [] });
    }
  });

  it("字节、行编辑距离、区块数或响应体积超限时统一降级", () => {
    for (const result of [
      diff("x".repeat(128 * 1024), "y".repeat(128 * 1024 + 1)),
      diff(null, "x\n".repeat(2049)),
      diff("a\nkeep\n".repeat(129), "b\nkeep\n".repeat(129)),
    ]) expect(result).toEqual({ kind: "large", hunks: [] });
  });
});

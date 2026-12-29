import { describe, expect, it } from "vitest";
import { projectTurnReview, sha256Bytes, turnReviewDiff, type TurnReviewFile } from "../src/index.ts";

const bytes = (text: string) => Buffer.from(text, "utf8");
const metadata = (before: Uint8Array, after: Uint8Array): TurnReviewFile => ({
  path: "src/文.ts", sources: ["edit"], beforeHash: sha256Bytes(before), afterHash: sha256Bytes(after),
});
const before = bytes("\uFEFF旧\r\n隔开\n删除\r\n不变\r\n保留\n末行");
const after = bytes("\uFEFF新\n隔开\n不变\r\n新增\n保留\n末行\r\n");
const file = metadata(before, after);
const hunks = turnReviewDiff(file.path, before, after).hunks;
const refs = hunks.map(({ ref }) => ref);

describe("按原始字节投影区块", () => {
  it("中文、字节序标记、混合行尾和末行精确还原，增删行不漂移", () => {
    expect(hunks).toHaveLength(4);
    const projected = projectTurnReview(file, before, after, [refs[2], refs[1]]);
    expect(projected.hunks).toEqual(hunks);
    expect(Buffer.from(projected.expected)).toEqual(after);
    expect(Buffer.from(projected.desired)).toEqual(bytes("\uFEFF新\n隔开\n删除\r\n不变\r\n保留\n末行\r\n"));
    const partial: TurnReviewFile = { ...file, hunkDecisions: [
      { ref: refs[1], state: "restored" }, { ref: refs[2], state: "restored" },
    ] };
    const final = projectTurnReview(partial, before, after, [refs[3], refs[0]]);
    expect(final.expected).toEqual(projected.desired);
    expect(Buffer.from(final.desired)).toEqual(before);
    expect(projectTurnReview(file, before, after, refs).desired).toEqual(final.desired);
  });

  it("重复区块按原位置区分，已接受内容和未选内容逐字节保留", () => {
    const a = bytes("old\nsame\nold\nsame\nold\n");
    const b = bytes("new\nsame\nnew\nsame\nnew\n");
    const item = metadata(a, b);
    const [first, middle] = turnReviewDiff(item.path, a, b).hunks;
    item.hunkDecisions = [{ ref: first.ref, state: "accepted" }];
    const result = projectTurnReview(item, a, b, [middle.ref]);
    expect(Buffer.from(result.desired)).toEqual(bytes("new\nsame\nold\nsame\nnew\n"));
    expect(() => projectTurnReview(item, a, b, [first.ref])).toThrow();
  });

  it("投影结果与入参及另一份输出无可变别名", () => {
    const a = Uint8Array.from(before);
    const b = Uint8Array.from(after);
    const result = projectTurnReview(file, a, b);
    result.expected.fill(0);
    expect(Buffer.from(result.desired)).toEqual(after);
    expect(Buffer.from(a)).toEqual(before);
    expect(Buffer.from(b)).toEqual(after);
  });

  it("哈希、原始引用、已存决定或整文件状态不匹配时拒绝投影", () => {
    const decision = { ref: refs[0], state: "restored" } as const;
    const partial: TurnReviewFile = { ...file, hunkDecisions: [decision] };
    for (const target of [
      { ...file, beforeHash: null }, { ...file, afterHash: null }, { ...file, accepted: true },
      { ...file, restoration: "restored" }, { ...file, restoration: "uncertain" },
      { ...file, hunkDecisions: [decision, decision] }, { ...file, hunkDecisions: [{ ...decision, state: "other" }] },
      { ...file, hunkDecisions: [{ ...decision, ref: "f".repeat(64) }] }, { ...partial, path: "other" },
    ] as TurnReviewFile[]) expect(() => projectTurnReview(target, before, after)).toThrow();
    for (const invalid of [[refs[0]], [refs[1], refs[1]], ["e".repeat(64)]]) {
      expect(() => projectTurnReview(partial, before, after, invalid)).toThrow();
    }
    expect(() => projectTurnReview(file, after, before)).toThrow();
  });

  it("没有可区分的多个文本区块时仅允许整文件操作", () => {
    for (const input of [bytes(""), bytes("single"), bytes("a\0b"), bytes("x".repeat(256 * 1024))]) {
      expect(() => projectTurnReview(metadata(input, bytes("changed")), input, bytes("changed"))).toThrow();
    }
  });
});

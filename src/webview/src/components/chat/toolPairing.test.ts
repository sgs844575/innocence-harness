import { describe, expect, it } from "vitest";
import type { MessagePart, ToolCallPart, ToolResultPart } from "../../../../shared/ipc";
import { buildToolRows } from "./toolRows";
import { snapshotToolParts } from "../../../../shared/toolPairing";

const image = { key: `sha256:${"a".repeat(64)}`, mediaType: "image/png", byteLength: 2 };
const document = { key: `sha256:${"b".repeat(64)}`, mediaType: "application/vnd.innocenceharness.preview+json", byteLength: 9 };
const call = (path: string, invocationId?: string, id = "shared"): ToolCallPart => ({
  type: "toolCall", toolName: "Read", id, args: { path }, invocationId,
});
const result = (content: string, invocationId?: string, toolCallId = "shared"): ToolResultPart => ({
  type: "toolResult", toolCallId, content, isError: false, invocationId,
});

describe("工具回执与快照关联", () => {
  it("相同模型编号的拒绝、图片和文档按调用实例匹配，不错放理由、附注或预览", () => {
    const rows = buildToolRows([
      call("report.pdf", "document"), call("private.png", "blocked"), call("ok.png", "image"),
      { ...result("image", "image"), previewRef: image },
      { ...result("denied\nuser note", "blocked"), isError: true, previewRef: image,
        permissionSource: "deniedNote", permissionNoteStart: 7, precheck: { decision: "ask", fallback: "timeout" } },
      { ...result("document", "document"), previewRef: document, permissionSource: "projectAllow",
        precheck: { decision: "allow", reason: "permitted" } },
    ]);
    expect(rows.map((row) => row.previewRef)).toEqual([document, undefined, image]);
    expect(rows.map((row) => row.permissionNote)).toEqual([undefined, "user note", undefined]);
    expect(rows.map((row) => row.permissionSource)).toEqual(["projectAllow", "deniedNote", undefined]);
    expect(rows.map((row) => row.precheckTarget)).toEqual(["report.pdf", "private.png", undefined]);
    expect(rows.map((row) => row.isError)).toEqual([false, true, false]);
  });

  it("实况与旧回执分开归属，带编号的调用不占用未编号的结果", () => {
    const rows = buildToolRows([
      call("active", "live"), call("old"), { ...result("old"), previewRef: image },
    ]);
    expect(rows.map((row) => row.resultText)).toEqual([undefined, "old"]);
    expect(rows.map((row) => row.previewRef)).toEqual([undefined, image]);
  });

  it("旧记录重号只在完整有序的结果批次内重放，不从下一步补齐", () => {
    const rows = buildToolRows([
      call("missing"), call("another"), result("ambiguous"),
      call("new"), result("complete"),
      call("last"), call("also"), result("A"), result("B"),
    ]);
    expect(rows.map((row) => row.resultText)).toEqual([undefined, undefined, "complete", "A", "B"]);
  });

  it.each([true, false])("旧实况调用重叠时，直到所有重号结果到达才可重新配对，流式 %s", (streaming) => {
    const reply = (name: string) => ({ ...result(name), ...(streaming ? {} : { durationMs: 1 }) });
    const parts = [call("slow"), call("fast"), reply("fast"), call("later"), reply("slow")];
    for (const row of buildToolRows(parts, streaming)) {
      expect(row.running).toBe(streaming);
      expect(!!row.waiting).toBe(!streaming);
      expect(row.resultText).toBeUndefined();
    }
    const complete = buildToolRows([...parts, reply("later"), call("next"), reply("next")], streaming);
    expect(complete.map((row) => row.resultText)).toEqual([undefined, undefined, undefined, "next"]);
  });

  it("旧实况重发后再次恢复不影响后续能唯一匹配的调用", () => {
    const live = [call("a"), call("b"), result("A"), result("B"), call("c"), { ...result("C"), durationMs: 2 }];
    const snapshot = snapshotToolParts(live);
    const restored = snapshotToolParts(snapshot, true);
    expect(restored).toEqual(snapshot);
    expect(buildToolRows(restored).map((row) => row.resultText)).toEqual([undefined, undefined, "C"]);
  });

  it("混合编号时较慢的有编号结果也归回原段，避免将两次旧调用合为同批", () => {
    const parts = [
      call("a", "one"), call("b"), call("c", "three"), result("A", "one"),
      { ...result("B"), durationMs: 1 }, call("d"), result("C", "three"), result("D"),
    ];
    const restored = snapshotToolParts(parts);
    expect(restored[5]).toMatchObject({ type: "toolResult", content: "C" });
    expect(buildToolRows(restored).map((row) => row.resultText)).toEqual(["A", "B", "C", "D"]);
  });

  const invalid: [string, MessagePart[]][] = [
    ["实例编号冲突", [call("x", "first"), call("y", "first"), result("only", "first")]],
    ["模型编号冲突", [call("x", "first"), result("alien", "first", "other")]],
    ["孤立结果", [result("prior"), call("later")]],
    ["实例编号失效", [call("x", " "), result("malformed", " ")]],
    ["实例编号带空格", [call("x", " padded "), result("malformed", " padded ")]],
    ["模型编号带空格", [{ ...call("x"), id: " bad " }, result("malformed", undefined, " bad ")]],
    ["实例结果重复", [call("x", "one"), result("first", "one"), result("second", "one")]],
    ["旧结果重复", [call("x"), result("first"), result("second")]],
    ["旧记录实况回执", [call("a"), call("b"), result("one"), { ...result("two"), permissionSource: "savedAllow" }]],
  ];
  it.each(invalid)("%s 时不猜测结果目标", (_, parts) => {
    for (const row of buildToolRows(parts)) {
      expect(row.running).toBe(false);
      expect(row.waiting).toBe(true);
      expect(row.resultText).toBeUndefined();
      expect(row.permissionSource).toBeUndefined();
    }
  });
});

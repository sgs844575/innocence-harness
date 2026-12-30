// 子代理档案 sidecar（subagentHistoryStore）直测：delta 不落盘、回放读回、
// 坏行防御与删除清理。临时目录隔离，不触碰真实 userData。
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  appendSubagentHistoryEvent,
  deleteSubagentHistory,
  readSubagentHistory,
  subagentHistoryFile,
} from "./subagentHistoryStore";
import type { SubagentLifecycleEvent } from "../shared/ipc";

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "ic-subagent-history-"));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const started: SubagentLifecycleEvent = {
  childId: "c1",
  parentSessionId: "s1",
  description: "定位渲染",
  status: "started",
  agentType: "explore",
  prompt: "去查",
  parentInvocationId: "inv-1",
};

describe("subagentHistoryStore", () => {
  it("工具回执保留明确取消，损坏、矛盾或缺失的记录不推断终态", () => {
    const file = path.join(dir, "s1.subagents.jsonl");
    const tool = { name: "Read", phase: "result", invocationId: "one", result: "cancelled", isError: true };
    const variants = [
      { outcome: "aborted" }, { outcome: "timeout" }, { outcome: "unstable" }, { outcome: "error" },
      { isError: false, outcome: "success" }, {}, { outcome: "cancelled" }, { isError: false, outcome: "aborted" },
      { outcome: "success" }, { phase: "call", outcome: "aborted" },
    ];
    writeFileSync(file, variants.map((variant, at) => JSON.stringify({
      at, event: { ...started, status: "running", tool: { ...tool, ...variant } },
    })).join("\n"), "utf8");
    expect(readSubagentHistory(file).map(entry => entry.event.tool?.outcome)).toEqual([
      "aborted", "timeout", "unstable", "error", "success", undefined, undefined, undefined, undefined, undefined,
    ]);
  });

  it("档案路径与主转录同目录（<id>.subagents.jsonl）；null 主文件无路径", () => {
    const mainFile = path.join(dir, "2026", "09", "04", "s1.jsonl");
    expect(subagentHistoryFile(mainFile, "s1")).toBe(path.join(dir, "2026", "09", "04", "s1.subagents.jsonl"));
    expect(subagentHistoryFile(null, "s1")).toBeNull();
  });

  it("追加事件按序落盘并可读回；delta/thinkingDelta 事件不落盘，textSegment/thinkingSegment 落盘", () => {
    const mainFile = path.join(dir, "2026", "09", "04", "s1.jsonl");
    const file = subagentHistoryFile(mainFile, "s1")!;
    appendSubagentHistoryEvent(file, started, 1000);
    appendSubagentHistoryEvent(file, { childId: "c1", parentSessionId: "s1", description: "", status: "running", delta: "流式增量" }, 1100);
    appendSubagentHistoryEvent(file, { childId: "c1", parentSessionId: "s1", description: "", status: "running", thinkingDelta: "推理增量" }, 1150);
    appendSubagentHistoryEvent(file, { childId: "c1", parentSessionId: "s1", description: "", status: "running", textSegment: "已闭合正文段" }, 1200);
    appendSubagentHistoryEvent(file, { childId: "c1", parentSessionId: "s1", description: "", status: "running", thinkingSegment: "已闭合思考段" }, 1250);
    appendSubagentHistoryEvent(
      file,
      { childId: "c1", parentSessionId: "s1", description: "", status: "running", tool: { name: "Edit", phase: "call", title: "a.ts", args: { file_path: "src/a.ts" } } },
      1300,
    );
    appendSubagentHistoryEvent(file, { childId: "c1", parentSessionId: "s1", description: "", status: "completed", final: "报告" }, 5000);
    const entries = readSubagentHistory(file);
    expect(entries).toHaveLength(5);
    expect(entries[0]).toEqual({ at: 1000, event: started });
    expect(entries[1]).toEqual({
      at: 1200,
      event: { childId: "c1", parentSessionId: "s1", description: "", status: "running", textSegment: "已闭合正文段" },
    });
    expect(entries[2]).toEqual({
      at: 1250,
      event: { childId: "c1", parentSessionId: "s1", description: "", status: "running", thinkingSegment: "已闭合思考段" },
    });
    expect(entries[3]).toEqual({
      at: 1300,
      event: { childId: "c1", parentSessionId: "s1", description: "", status: "running", tool: { name: "Edit", phase: "call", title: "a.ts", args: { file_path: "src/a.ts" } } },
    });
    expect(entries[4]).toEqual({ at: 5000, event: { childId: "c1", parentSessionId: "s1", description: "", status: "completed", final: "报告" } });
  });

  it("缺文件返回空；坏行/不完整行跳过，好行仍可回放", () => {
    const mainFile = path.join(dir, "2026", "09", "04", "s1.jsonl");
    expect(readSubagentHistory(subagentHistoryFile(path.join(dir, "none.jsonl"), "none"))).toEqual([]);
    const file = subagentHistoryFile(mainFile, "s1")!;
    appendSubagentHistoryEvent(file, started, 1000);
    writeFileSync(file, "{ 截断行\n{\"at\":\"x\"}\n" + readFileSync(file, "utf8"), "utf8");
    const entries = readSubagentHistory(file);
    expect(entries).toEqual([{ at: 1000, event: started }]);
  });

  it("同一运行保留初始名称和每次续跑的调用，拒绝混入其他父会话或伪造控制", () => {
    const file = path.join(dir, "s1.subagents.jsonl");
    const open = { ...started, displayName: "原名称", canCancel: true };
    appendSubagentHistoryEvent(file, open, 100);
    appendSubagentHistoryEvent(file, { ...started, status: "completed" }, 200);
    appendSubagentHistoryEvent(file, {
      ...open, parentInvocationId: "next", status: "running", resumed: true, prompt: "follow-up",
    }, 300);
    expect(readFileSync(file, "utf8")).not.toContain("canCancel");
    const extra = [
      { at: 400, event: { ...open, parentSessionId: "other", prompt: "foreign private task" } },
      { at: 500, event: { ...open, status: "unknown" } },
      { at: 600, live: true, canCancel: true, event: { ...open, status: "running", parentInvocationId: "next" } },
    ];
    writeFileSync(file, readFileSync(file, "utf8") + extra.map(record => JSON.stringify(record)).join("\n"), "utf8");
    const records = readSubagentHistory(file, "s1");
    expect(records.map(entry => entry.event.parentInvocationId)).toEqual(["inv-1", "inv-1", "next", "next"]);
    expect(records[0]?.event.displayName).toBe("原名称");
    expect(records[2]?.event).toMatchObject({ resumed: true, displayName: "原名称" });
    expect(JSON.stringify(records)).not.toMatch(/foreign|canCancel|live/);
  });

  it("档案不可读与从未产生档案分别返回失败和空清单", () => {
    expect(readSubagentHistory(path.join(dir, "absent"), "s1")).toEqual([]);
    expect(() => readSubagentHistory(dir, "s1")).toThrow("Subagent history unavailable");
  });

  it("正文和工具坏行不进入回放，不影响后续合法记录，控制字段不能从旧档案注入", () => {
    const file = path.join(dir, "s1.subagents.jsonl");
    const malformed = [
      ...["prompt", "final", "error", "thinkingSegment", "textSegment", "delta", "thinkingDelta"].map(name => ({ [name]: {} })),
      ...[null, [], "bad", 1, {}, { name: "Read", phase: "other" }, { name: 4, phase: "call" },
        { name: "Read", phase: "call", title: [] }, { name: "Read", phase: "result", result: 7 },
        { name: "Read", phase: "call", args: "bad" }].map(tool => ({ tool })),
    ];
    const lines = malformed.map(part => ({ ...started, status: "running", ...part }));
    const terminal = { ...started, status: "completed", final: "done" };
    const rows = [started, ...lines, terminal].map((event, at) => JSON.stringify({
      at, live: true, canCancel: true, event: { ...event, live: true, canCancel: true },
    }));
    writeFileSync(file, rows.join("\n"), "utf8");
    expect(readSubagentHistory(file, "s1")).toEqual([
      { at: 0, event: started }, { at: rows.length - 1, event: terminal },
    ]);
  });

  it("空 parentSessionId 事件不落盘（无主事件不汇入垃圾档案）", () => {
    const file = subagentHistoryFile(path.join(dir, "s0.jsonl"), "")!;
    appendSubagentHistoryEvent(file, { childId: "c0", parentSessionId: "", description: "", status: "started" }, 1000);
    expect(existsSync(file)).toBe(false);
  });

  it("删除档案（force）；null 路径无操作", () => {
    const mainFile = path.join(dir, "2026", "09", "04", "s1.jsonl");
    const file = subagentHistoryFile(mainFile, "s1")!;
    appendSubagentHistoryEvent(file, started, 1000);
    expect(existsSync(file)).toBe(true);
    deleteSubagentHistory(file);
    expect(existsSync(file)).toBe(false);
    expect(() => deleteSubagentHistory(null)).not.toThrow();
  });
});

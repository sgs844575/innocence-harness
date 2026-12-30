import { describe, expect, it } from "vitest";
import type { MessagePart, PermissionSource } from "../../../../shared/ipc";
import { buildToolRows, latestTodos, runToolsToTimelineRows } from "./toolRows";
import { segmentParts } from "./segmentParts";
import { pairedRunTools } from "../../state/subagentTools";
import { groupToolRows } from "./toolGrouping";

describe("segmentParts", () => {
  it("同类相邻 part 合并，工具段连续归并", () => {
    const parts: MessagePart[] = [
      { type: "thinking", text: "a" },
      { type: "thinking", text: "b" },
      { type: "text", text: "t1" },
      { type: "toolCall", id: "c1", toolName: "Read", args: {} },
      { type: "toolResult", toolCallId: "c1", content: "ok", isError: false },
      { type: "toolCall", id: "c2", toolName: "Edit", args: {} },
      { type: "text", text: "t2" },
    ];
    const segments = segmentParts(parts);
    expect(segments.map((s) => s.kind)).toEqual(["thinking", "text", "tools", "text"]);
    expect(segments[0]).toMatchObject({ text: "ab" });
    expect(segments[2]).toMatchObject({ parts: expect.arrayContaining([expect.objectContaining({ id: "c2" })]) });
  });

  it("交错推理流：工具边界内正文归并成一段、思考归并成一段", () => {
    const parts: MessagePart[] = [
      { type: "thinking", text: "t1" },
      { type: "text", text: '{"a": ' },
      { type: "thinking", text: "t2" },
      { type: "text", text: "1}" },
    ];
    const segments = segmentParts(parts);
    expect(segments.map((s) => s.kind)).toEqual(["thinking", "text"]);
    expect(segments[0]).toMatchObject({ text: "t1t2" });
    expect(segments[1]).toMatchObject({ text: '{"a": 1}' });
  });

  it("工具边界挡住跨段归并：后续步骤的思考/正文不并入前文", () => {
    const parts: MessagePart[] = [
      { type: "thinking", text: "t1" },
      { type: "text", text: "x1" },
      { type: "toolCall", id: "c1", toolName: "Read", args: {} },
      { type: "toolResult", toolCallId: "c1", content: "ok", isError: false },
      { type: "thinking", text: "t2" },
      { type: "text", text: "x2" },
    ];
    const segments = segmentParts(parts);
    expect(segments.map((s) => s.kind)).toEqual(["thinking", "text", "tools", "thinking", "text"]);
    expect(segments[1]).toMatchObject({ text: "x1" });
    expect(segments[3]).toMatchObject({ text: "t2" });
    expect(segments[4]).toMatchObject({ text: "x2" });
  });
});

describe("buildToolRows", () => {
  const previewRef = { key: `sha256:${"a".repeat(64)}`, mediaType: "image/png", byteLength: 100 };

  it("实况乱序和重放复用同一工具编号时，快照不会显示在被拒绝的行下", () => {
    const call = (path: string, invocationId?: string): MessagePart => ({
      type: "toolCall", id: "read", toolName: "Read", args: { path }, invocationId,
    });
    const result = (isError: boolean, invocationId?: string): MessagePart => ({
      type: "toolResult", toolCallId: "read", isError, content: isError ? "denied" : "ok", previewRef, invocationId,
    });
    for (const parts of [
      [call("a", "i1"), call("b", "i2"), result(false, "i2"), result(true, "i1")],
      [call("a"), call("b"), result(true), result(false)],
    ]) {
      const rows = buildToolRows(parts);
      expect(rows[0]).toMatchObject({ filePath: "a", isError: true });
      expect(rows[0]!.previewRef).toBeUndefined();
      expect(rows[1]).toMatchObject({ filePath: "b", previewRef, isError: false });
      expect(groupToolRows(rows, { explore: true, changes: true, terminal: true })).toMatchObject([{ kind: "group", category: "explore", rows }]);
    }
  });

  it("子代理读取的快照仅投影到对应的已完成调用", () => {
    const rows = runToolsToTimelineRows(pairedRunTools([
      { name: "Read", phase: "call", at: 1, invocationId: "a", args: { path: "first.png" } },
      { name: "Read", phase: "call", at: 2, invocationId: "b", args: { path: "second.png" } },
      { name: "Read", phase: "result", at: 3, invocationId: "b", previewRef, result: "image" },
    ]));
    expect(rows[0]!.previewRef).toBeUndefined();
    expect(rows[1]).toMatchObject({ previewRef, filePath: "second.png", running: false });
  });

  it("编辑行：文件名 + 目录 + ±行数；流式无结果 = 运行中", () => {
    const parts: MessagePart[] = [
      { type: "toolCall", id: "c1", toolName: "Edit", args: { file_path: "D:/x/src/app.css", old_string: "a\nb", new_string: "a\nc\nd" } },
      { type: "toolResult", toolCallId: "c1", content: "done", isError: false, durationMs: 12 },
      { type: "toolCall", id: "c2", toolName: "Bash", args: { command: "npm test" } },
    ];
    const rows = buildToolRows(parts, true);
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({
      verbKey: "tool.verb.edit",
      title: "app.css",
      detail: "D:/x/src",
      filePath: "D:/x/src/app.css",
      additions: 3,
      deletions: 2,
      running: false,
      isError: false,
      resultText: "done",
      diff: { removed: "a\nb", added: "a\nc\nd" },
    });
    expect(rows[1]).toMatchObject({ verbKey: "tool.verb.bash", title: "npm test", running: true, command: "npm test" });
  });

  it("结果来源按 toolCallId 投影到对应行，旧结果保持未知", () => {
    const parts: MessagePart[] = [
      { type: "toolCall", id: "c1", toolName: "Read", args: { path: "docs/a.md" } },
      { type: "toolResult", toolCallId: "c1", content: "a", isError: false, permissionSource: "projectAllow" },
      { type: "toolCall", id: "c2", toolName: "Read", args: { path: "docs/b.md" } },
      { type: "toolResult", toolCallId: "c2", content: "b", isError: false, permissionSource: "projectDeny" },
      { type: "toolCall", id: "c3", toolName: "Read", args: { path: "docs/c.md" } },
      { type: "toolResult", toolCallId: "c3", content: "c", isError: false, permissionSource: "sessionGrant" },
      { type: "toolCall", id: "c4", toolName: "Read", args: { path: "docs/old.md" } },
      { type: "toolResult", toolCallId: "c4", content: "old", isError: false },
    ];
    expect(buildToolRows(parts).map((row) => row.permissionSource)).toEqual([
      "projectAllow", "projectDeny", "sessionGrant", undefined,
    ]);
  });

  it("预审按 toolCallId 投影，保留允许、拒绝、缓存与回落原因", () => {
    const rows = buildToolRows([
      { type: "toolCall", id: "allow", toolName: "Read", args: { path: "docs/a.md" } },
      { type: "toolResult", toolCallId: "allow", content: "ok", isError: false, precheck: { decision: "allow", reason: "只读访问。" } },
      { type: "toolCall", id: "cached", toolName: "Edit", args: { path: "docs/b.md" } },
      { type: "toolResult", toolCallId: "cached", content: "ok", isError: false, precheck: { decision: "allow", reason: "改动可逆。", cached: true } },
      { type: "toolCall", id: "deny", toolName: "Bash", args: { command: "rm -rf build/dist" } },
      { type: "toolResult", toolCallId: "deny", content: "denied", isError: true, precheck: { decision: "deny", reason: "超出请求范围。" } },
      { type: "toolCall", id: "ask", toolName: "Write", args: { path: "docs/c.md" } },
      { type: "toolResult", toolCallId: "ask", content: "ok", isError: false, precheck: { decision: "ask", fallback: "timeout" } },
      { type: "toolCall", id: "legacy", toolName: "Read", args: { path: "docs/old.md" } },
      { type: "toolResult", toolCallId: "legacy", content: "ok", isError: false },
    ]);
    expect(rows.map((row) => row.precheck)).toEqual([
      { decision: "allow", reason: "只读访问。" },
      { decision: "allow", reason: "改动可逆。", cached: true },
      { decision: "deny", reason: "超出请求范围。" },
      { decision: "ask", fallback: "timeout" },
      undefined,
    ]);
  });

  it("不从权限来源推断预审，忽略非法运行时预审数据", () => {
    const malformed = [
      null,
      "allow",
      { decision: "allow" },
      { decision: "allow", reason: 7 },
      { decision: "deny", reason: "ok", cached: "yes" },
      { decision: "ask", fallback: "unknown", reason: "ok" },
      { decision: "ask", fallback: "error", reason: 7 },
    ];
    const parts = malformed.map((precheck, index) => [
      { type: "toolCall" as const, id: `c${index}`, toolName: "Read", args: { path: `docs/${index}.md` } },
      { type: "toolResult" as const, toolCallId: `c${index}`, content: "ok", isError: false, permissionSource: "projectAllow" as const, precheck },
    ]).flat() as unknown as MessagePart[];
    expect(buildToolRows(parts).map((row) => row.precheck)).toEqual(malformed.map(() => undefined));
  });

  it("回执目标使用实际文件路径或计划摘要/首行，不采用模拟结果文本", () => {
    const plan = "第一步：核对配置。\n第二步：整理命令。\n最后一行：运行检查。";
    const rows = buildToolRows([
      { type: "toolCall", id: "read", toolName: "Read", args: { path: "docs/guide.md" } },
      { type: "toolResult", toolCallId: "read", content: "not the target", isError: false, permissionSource: "allowOnce" },
      { type: "toolCall", id: "bash", toolName: "Bash", args: { command: "npm test && npm run build" } },
      { type: "toolResult", toolCallId: "bash", content: "not the target", isError: false, permissionSource: "allowedSession" },
      { type: "toolCall", id: "plan-1", toolName: "plan_submit", args: { plan, summary: "整理启动步骤" } },
      { type: "toolResult", toolCallId: "plan-1", content: "not the target", isError: false, permissionSource: "planApproved" },
      { type: "toolCall", id: "plan-2", toolName: "plan_submit", args: { plan } },
      { type: "toolResult", toolCallId: "plan-2", content: "not the target", isError: false, permissionSource: "planApproved" },
      { type: "toolCall", id: "plan-empty", toolName: "plan_submit", args: {} },
      { type: "toolResult", toolCallId: "plan-empty", content: "not the target", isError: true, permissionSource: "denied" },
    ]);
    expect(rows.map((row) => row.permissionTarget)).toEqual([
      "Read · read · docs/guide.md",
      "Bash · execute · npm test && npm run build",
      "整理启动步骤",
      "第一步：核对配置。",
      "plan_submit · submit · session",
    ]);
  });

  it("目标动作匹配已提交工具定义，Edit 使用 write", () => {
    const rows = buildToolRows([
      { type: "toolCall", id: "edit", toolName: "Edit", args: { path: "src/a.ts" } },
      { type: "toolResult", toolCallId: "edit", content: "done", isError: false, permissionSource: "allowOnce" },
      { type: "toolCall", id: "write", toolName: "Write", args: { path: "src/b.ts" } },
      { type: "toolResult", toolCallId: "write", content: "done", isError: false, permissionSource: "allowOnce" },
    ]);
    expect(rows.map((row) => row.permissionTarget)).toEqual([
      "Edit · write · src/a.ts",
      "Write · write · src/b.ts",
    ]);
  });

  it("未知工具不猜测动作或范围，缺少 scope 的已知工具也不保留尾部分隔符", () => {
    const rows = buildToolRows([
      { type: "toolCall", id: "plugin", toolName: "plugin_plan_review", args: { plan: "不要当作计划正文", path: "invented.md" } },
      { type: "toolResult", toolCallId: "plugin", content: "done", isError: false, permissionSource: "allowOnce" },
      { type: "toolCall", id: "read-empty", toolName: "Read", args: {} },
      { type: "toolResult", toolCallId: "read-empty", content: "failed", isError: true, permissionSource: "denied" },
      { type: "toolCall", id: "bash-empty", toolName: "Bash", args: {} },
      { type: "toolResult", toolCallId: "bash-empty", content: "failed", isError: true, permissionSource: "denied" },
    ]);
    expect(rows.map((row) => row.permissionTarget)).toEqual([
      "plugin_plan_review",
      "Read",
      "Bash",
    ]);
  });

  it("拒绝附注仅从对应结果的 offset 提取，保留 UTF-16 原文", () => {
    const note = "  附言一\n附言二  ";
    const content = `denied\n${note}`;
    const rows = buildToolRows([
      { type: "toolCall", id: "read", toolName: "Read", args: { path: ".env" } },
      { type: "toolResult", toolCallId: "read", content, isError: true, permissionSource: "deniedNote", permissionNoteStart: content.length - note.length },
      { type: "toolCall", id: "other", toolName: "Read", args: { path: "other.env" } },
      { type: "toolResult", toolCallId: "other", content: `denied\n${note}`, isError: true, permissionSource: "savedDenyNote", permissionNoteStart: 999 },
      { type: "toolCall", id: "allow", toolName: "Read", args: { path: "a.md" } },
      { type: "toolResult", toolCallId: "allow", content, isError: false, permissionSource: "allowOnce", permissionNoteStart: 7 },
    ]);
    expect(rows.map((row) => row.permissionNote)).toEqual([note, undefined, undefined]);
    expect(rows.map((row) => row.permissionSource)).toEqual(["deniedNote", "savedDenyNote", "allowOnce"]);
  });

  it("todo 行标题取 in_progress 项，detail 为完成计数", () => {
    const parts: MessagePart[] = [
      {
        type: "toolCall",
        id: "c1",
        toolName: "TodoWrite",
        args: {
          todos: [
            { content: "甲", status: "completed" },
            { content: "乙", status: "in_progress" },
          ],
        },
      },
    ];
    expect(buildToolRows(parts)[0]).toMatchObject({ verbKey: "tool.verb.todo", title: "乙", detail: "1/2" });
  });
});

describe("runToolsToTimelineRows", () => {
  it.each(["Read", "Edit", "Write"])("工具行、预审和人工回执沿用 %s 实际判定的路径", (name) => {
    const [row] = runToolsToTimelineRows([{
      name, done: true, at: 1, invocationId: "checked-call",
      args: { path: "docs/checked.md", file_path: "docs/unrelated.md" },
      precheck: { decision: "ask", fallback: "undecided" }, permissionSource: "allowOnce",
    }]);
    expect(row).toMatchObject({
      title: "checked.md", filePath: "docs/checked.md", precheckTarget: "docs/checked.md",
      permissionTarget: `${name} · ${name === "Read" ? "read" : "write"} · docs/checked.md`,
    });
  });

  it("面板轨迹行→时间线工具行：摘要作标题、未配对=运行中、result 作展开内容", () => {
    const rows = runToolsToTimelineRows([
      { name: "Grep", done: true, isError: false, title: "pairedRunTools", result: "无匹配", at: 1 },
      { name: "Read", done: false, title: "a.ts", at: 2 },
    ]);
    expect(rows[0]).toMatchObject({
      toolName: "Grep",
      verbKey: "tool.verb.grep",
      title: "pairedRunTools",
      running: false,
      isError: false,
      resultText: "无匹配",
    });
    expect(rows[1]).toMatchObject({ toolName: "Read", verbKey: "tool.verb.read", title: "a.ts", running: true, isError: false });
    expect("resultText" in rows[1]).toBe(false);
  });

  it("有 args 投影时复用 summarize()：文件路径/±diff 计数/展开明细全量产出", () => {
    const rows = runToolsToTimelineRows([
      {
        name: "Edit",
        done: true,
        isError: false,
        title: "a.ts",
        args: { file_path: "D:/x/src/a.ts", old_string: "a\nb", new_string: "a\nc\nd" },
        result: "done",
        at: 1,
      },
      { name: "Bash", done: false, args: { command: "npm test" }, at: 2 },
      {
        name: "TodoWrite",
        done: true,
        args: { todos: [{ content: "甲", status: "completed" }, { content: "乙", status: "in_progress" }] },
        at: 3,
      },
    ]);
    expect(rows[0]).toMatchObject({
      id: "run-tool-0",
      verbKey: "tool.verb.edit",
      title: "a.ts",
      detail: "D:/x/src",
      filePath: "D:/x/src/a.ts",
      additions: 3,
      deletions: 2,
      diff: { removed: "a\nb", added: "a\nc\nd" },
      running: false,
      resultText: "done",
    });
    expect(rows[1]).toMatchObject({ verbKey: "tool.verb.bash", title: "npm test", command: "npm test", running: true });
    expect(rows[2]).toMatchObject({
      verbKey: "tool.verb.todo",
      title: "乙",
      detail: "1/2",
      todos: [
        { content: "甲", status: "completed" },
        { content: "乙", status: "in_progress" },
      ],
    });
  });

  it("轨迹行也投影真实目标与对应结果的拒绝附注", () => {
    const note = "轨迹附言";
    const result = `denied\n${note}`;
    const rows = runToolsToTimelineRows([
      { name: "Read", done: true, args: { path: "docs/guide.md" }, result, permissionNoteStart: result.length - note.length, permissionSource: "deniedNote" as PermissionSource, at: 1 },
    ]);
    expect(rows[0]).toMatchObject({
      permissionTarget: "Read · read · docs/guide.md",
      permissionNote: note,
      permissionSource: "deniedNote",
    });
  });

  it("未知轨迹工具不猜测回执目标", () => {
    const rows = runToolsToTimelineRows([
      { name: "plugin_plan_review", done: true, args: { plan: "不是计划工具" }, permissionSource: "allowOnce", at: 1 },
    ]);
    expect(rows[0]?.permissionTarget).toBe("plugin_plan_review");
  });

  it("args 派生不出标题时回退轨迹摘要", () => {
    const rows = runToolsToTimelineRows([
      { name: "WebFetch", done: true, title: "example.test", args: { mode: "text" }, at: 1 },
    ]);
    expect(rows[0]).toMatchObject({ title: "example.test" });
  });
});

describe("latestTodos", () => {
  it("取最近一次 todo 工具调用，状态归一", () => {
    const messages = [
      {
        parts: [
          { type: "toolCall", id: "c1", toolName: "TodoWrite", args: { todos: [{ content: "旧", status: "pending" }] } },
        ] as MessagePart[],
      },
      {
        parts: [
          {
            type: "toolCall",
            id: "c2",
            toolName: "TodoWrite",
            args: {
              todos: [
                { content: "新-完成", status: "completed" },
                { content: "新-异常态", status: "weird" },
              ],
            },
          },
        ] as MessagePart[],
      },
    ];
    expect(latestTodos(messages)).toEqual([
      { content: "新-完成", status: "completed" },
      { content: "新-异常态", status: "pending" },
    ]);
  });

  it("没有 todo 调用时为空", () => {
    expect(latestTodos([{ parts: [{ type: "text", text: "x" }] as MessagePart[] }])).toEqual([]);
  });
});


it("只投影真实工具和明确的取消，历史缺报保持等待，回执乱序不改变身份", () => {
  const parts: MessagePart[] = ["mcp__a__task", "memory_write", "dsh__b__read", "Bash", "Read"].map((toolName, i) => ({
    type: "toolCall", id: "repeat", toolName, args: { path: "/same" }, invocationId: "run-" + i,
  }));
  parts.push(
    { type: "toolResult", toolCallId: "repeat", invocationId: "run-3", isError: true, content: "stop", outcome: "aborted" },
    { type: "toolResult", toolCallId: "repeat", invocationId: "run-2", isError: true, content: "aborted" },
    { type: "toolResult", toolCallId: "repeat", invocationId: "run-1", isError: true, content: "aborted", outcome: "timeout" },
  );
  const rows = buildToolRows(parts);
  expect(rows.slice(0, 3).map(row => row.verbKey)).toEqual(Array(3).fill("tool.verb.default"));
  expect(rows.slice(0, 3).every(row => !row.filePath && !row.cancelled)).toBe(true);
  expect(rows[3]).toMatchObject({ cancelled: true, running: false, resultText: "stop" });
  expect(rows[4]).toMatchObject({ waiting: true, running: false });
  expect(new Set(rows.map(row => row.rowKey)).size).toBe(5);
  expect(rows.map(row => row.rowKey)).toEqual(buildToolRows(parts.slice(0, 5), true).map(row => row.rowKey));
});

it("不从工具名子串推测待办，旧编号复用逐次保留独立调用", () => {
  const parts: MessagePart[] = [0, 1, 2].map(() => ({
    type: "toolCall", id: "same", toolName: "mcp__x__todo", args: { todos: [{ content: "Injected" }] },
  }));
  expect(latestTodos([{ parts }])).toEqual([]);
  expect(new Set(buildToolRows(parts).map(row => row.rowKey)).size).toBe(3);
});

it("损坏的终态不覆盖明确的回执成功或失败，主会话和子轨迹保持一致", () => {
  for (const outcome of ["aborted", "error", "timeout", "unstable"] as const) {
    const [main] = buildToolRows([
      { type: "toolCall", toolName: "Bash", id: "x", args: {} },
      { type: "toolResult", toolCallId: "x", content: "ok", isError: false, outcome },
    ]);
    const [child] = runToolsToTimelineRows([{ name: "Bash", at: 0, done: true, isError: false, outcome }]);
    for (const row of [main, child]) {
      expect(row?.isError).toBe(false);
      expect(row?.cancelled).toBeUndefined();
    }
  }
  const [invalid] = runToolsToTimelineRows([{ name: "Bash", at: 0, done: true, isError: true, outcome: "success" }]);
  expect(invalid?.isError).toBe(true);
});

import { describe, expect, it } from "vitest";
import type { HarnessSettings } from "../../../../shared/ipc";
import {
  categoryForRow,
  groupToolRows,
  applyPendingBoundaries,
  streamDisplayFromSettings,
  type ToolGroupingOptions,
} from "./toolGrouping";
import type { ToolRowModel } from "./toolRows";

function row(overrides: Partial<ToolRowModel> & { id: string }): ToolRowModel {
  return { toolName: "Read", verbKey: "tool.verb.read", title: "", running: false, isError: false, ...overrides };
}

const ALL_ON: ToolGroupingOptions = { explore: true, terminal: true, changes: true };

describe("categoryForRow", () => {
  it.each([
    ["explore", ["Read", "Glob", "Grep"]],
    ["changes", ["Write", "Edit"]],
    ["terminal", ["Bash", "Shell", "Terminal", "remote_shell"]],
    ["repeated", ["mcp__x__read", "read_reference", "memory_write", "web_fetch", "BashLike", "__proto__"]],
    [undefined, ["TodoWrite", "Task", "ask_user", "plan_submit", "", " "]]
  ] as const)("按注册工具身份归类 %s，不从展示动词或参数推断", (expected, names) => {
    for (const toolName of names) expect(categoryForRow(row({ id: "1", toolName }))).toBe(expected);
  });
});

describe("groupToolRows", () => {
  const reads = [
    row({ id: "r1", toolName: "Read", verbKey: "tool.verb.read", title: "a.ts" }),
    row({ id: "r2", toolName: "Grep", verbKey: "tool.verb.grep", title: "foo" }),
    row({ id: "r3", toolName: "Glob", verbKey: "tool.verb.glob", title: "*.ts" }),
  ];
  const shells = [
    row({ id: "s1", toolName: "Bash", verbKey: "tool.verb.bash", title: "npm test", command: "npm test" }),
    row({ id: "s2", toolName: "Bash", verbKey: "tool.verb.bash", title: "npm run build", command: "npm run build" }),
  ];
  const writes = [
    row({ id: "w1", toolName: "Write", verbKey: "tool.verb.write", title: "a.ts" }),
    row({ id: "w2", toolName: "Edit", verbKey: "tool.verb.edit", title: "b.ts" }),
  ];

  it("2+ 连续同类行聚合成组（组内保序），单行保持原行", () => {
    const items = groupToolRows([...reads, writes[0]!], ALL_ON);
    expect(items).toHaveLength(2);
    expect(items[0]).toMatchObject({ kind: "group", category: "explore", id: "explore:r1" });
    expect((items[0] as { rows: ToolRowModel[] }).rows.map((r) => r.id)).toEqual(["r1", "r2", "r3"]);
    expect(items[1]).toMatchObject({ kind: "row", row: { id: "w1" } });
  });

  it("只读与其他命令归入同一连续命令段，其他类别单独成组", () => {
    const lsRow = row({ id: "s1b", toolName: "Bash", verbKey: "tool.verb.bash", title: "ls", command: "ls" });
    const items = groupToolRows([shells[0]!, lsRow, shells[1]!], ALL_ON);
    expect(items).toMatchObject([{ kind: "group", category: "terminal", rows: [shells[0], lsRow, shells[1]] }]);
    const grouped = groupToolRows([shells[0]!, shells[1]!, reads[0]!, reads[1]!], ALL_ON);
    expect(grouped.map((item) => [item.kind, item.kind === "group" ? item.category : undefined])).toEqual([
      ["group", "terminal"],
      ["group", "explore"],
    ]);
  });

  it("类别被设置关闭时该行不参与分组（其余类别照常）", () => {
    const options: ToolGroupingOptions = { explore: false, terminal: true, changes: false };
    const items = groupToolRows([...reads, ...shells, ...writes], options);
    expect(items.map((item) => item.kind)).toEqual(["row", "row", "row", "group", "row", "row"]);
    expect(items[3]).toMatchObject({ category: "terminal" });
  });

  it("changes 显式关闭：写入/编辑行保持原行", () => {
    const items = groupToolRows(writes, { explore: true, terminal: true, changes: false });
    expect(items.map((item) => item.kind)).toEqual(["row", "row"]);
  });

  it("todo/task 行不入组也不影响相邻段的连续性判断", () => {
    const todo = row({ id: "t1", toolName: "TodoWrite", verbKey: "tool.verb.todo" });
    const task = row({ id: "t2", toolName: "Task", verbKey: "tool.verb.task" });
    const items = groupToolRows([reads[0]!, todo, reads[1]!, reads[2]!, task], ALL_ON);
    expect(items.map((item) => item.kind)).toEqual(["row", "row", "group", "row"]);
  });

  it("空输入 → 空列表", () => {
    expect(groupToolRows([], ALL_ON)).toEqual([]);
  });

  it("连续带预审的工具行归组并保留每次的理由", () => {
    const rows = ["a", "b", "c"].map((id) => row({
      id,
      title: `${id}.md`,
      precheck: { decision: "allow" as const, reason: `只读 ${id}` },
    }));
    expect(groupToolRows(rows, ALL_ON)).toMatchObject([{ kind: "group", rows }]);
  });
});

describe("streamDisplayFromSettings", () => {
  it("缺省设置 → 产品默认：思考、待办与四类分组均开启", () => {
    expect(streamDisplayFromSettings(null)).toEqual({
      aggregateResponse: false,
      showThinking: true,
      showTodos: true,
      grouping: { explore: true, terminal: true, changes: true, repeated: true },
    });
    expect(streamDisplayFromSettings(undefined)).toEqual({
      aggregateResponse: false,
      showThinking: true,
      showTodos: true,
      grouping: { explore: true, terminal: true, changes: true, repeated: true },
    });
  });

  it("显式关闭逐项生效", () => {
    const settings = {
      showThinking: false,
      showTodos: false,
      groupExploreTools: false,
      groupTerminalCommands: false,
      groupFileChanges: false,
      groupRepeatedTools: false,
    } as HarnessSettings;
    expect(streamDisplayFromSettings(settings)).toEqual({
      aggregateResponse: false,
      showThinking: false,
      showTodos: false,
      grouping: { explore: false, terminal: false, changes: false, repeated: false },
    });
  });
});


it("其他工具按全名区分来源、大小写和相邻调用，首行身份在追加时保持稳定", () => {
  const rows = ["mcp__a__Read", "mcp__a__Read", "mcp__a__Read", "mcp__A__Read", "mcp__b__Read", "mcp__b__Read"]
    .map((toolName, i) => row({ id: "same", rowKey: "order-" + i, toolName }));
  const first = groupToolRows(rows.slice(0, 2), ALL_ON);
  const group = groupToolRows(rows, ALL_ON);
  expect(group.map(item => item.kind === "row" ? item.row.rowKey : item.rows.length)).toEqual([3, "order-3", 2]);
  expect(first[0]).toMatchObject({ id: "repeated:order-0" });
  expect(group[0]).toMatchObject({ id: "repeated:order-0" });
  expect(group[2]).toMatchObject({ id: "repeated:order-4" });
  expect(groupToolRows(rows, { ...ALL_ON, repeated: false })).toEqual(rows.map(row => ({ kind: "row", row })));
});

it("待审批只按调用实例独立展示，原始行不变，结算后恢复连续段", () => {
  const rows = [1, 2, 3, 4].map(n => row({ id: "same", running: true, invocationId: "r" + n }));
  const boundary = applyPendingBoundaries(rows, new Set(["r2"]));
  expect(groupToolRows(boundary, ALL_ON).map(item => item.kind)).toEqual(["row", "row", "group"]);
  expect(groupToolRows(rows, ALL_ON)).toMatchObject([{ kind: "group", rows }]);
});

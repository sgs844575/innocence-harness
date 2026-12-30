// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { SubagentRun } from "../../state/subagentRuns";
import { TaskRunProvider } from "./TaskRunLink";
import { ToolRow } from "./ToolRow";
import { buildToolRows } from "./toolRows";

afterEach(cleanup);

const run: SubagentRun = {
  parentSessionId: "parent", childId: "child", shortId: "#ABC1", parentInvocationId: "current",
  invocationIds: ["first", "current"], displayName: "Selected", description: "Short summary",
  prompt: "Private instructions", entries: [], startedAt: 10, text: "", status: "running",
};

it("原始与续跑任务行使用选中时真实名称和编号，不以提示或结果推断身份", () => {
  const onOpen = vi.fn();
  const list = (invocationId: string, candidates: SubagentRun[]) => {
    const row = buildToolRows([{
      type: "toolCall", toolName: "Task", id: "tool", invocationId, args: { prompt: "Private instructions" },
    }])[0]!;
    return <TaskRunProvider runs={candidates} sessionId="parent">
      <ToolRow row={row} onOpenSubagent={onOpen} t={key => key} />
    </TaskRunProvider>;
  };
  const { rerender } = render(list("first", [run]));
  const row = () => screen.getByTestId("task-run-link");
  expect(row()).toHaveTextContent("Selected");
  expect(row()).toHaveTextContent("#ABC1");
  expect(row()).toHaveTextContent("Short summary");
  expect(document.body).not.toHaveTextContent("Private instructions");
  fireEvent.click(row());
  expect(onOpen).toHaveBeenLastCalledWith({ invocationId: "first" });
  rerender(list("current", [run]));
  expect(row()).toHaveTextContent("#ABC1");
  rerender(list("first", [run, { ...run, childId: "other" }]));
  expect(row()).not.toHaveTextContent("Selected");
  rerender(list("first", [{ ...run, parentSessionId: "other" }]));
  expect(row()).not.toHaveTextContent("Selected");
  expect(document.body).not.toHaveTextContent("Private instructions");
});

it("无可验证归属时，描述嵌入整个指令不作为任务摘要", () => {
  const row = buildToolRows([{ type: "toolCall", toolName: "Task", id: "tool",
    args: { description: "Check: do not show.", prompt: "do  not\nshow." } }])[0]!;
  expect(row.title).toBe("");
});

it("失败的任务行仍标记失败，但不在运行详情外渲染回显指令的原始结果", () => {
  const row = buildToolRows([{
    type: "toolCall", toolName: "Task", id: "tool",
    args: { description: "Check: do not show.", prompt: "do not show." },
  }])[0]!;
  render(<ToolRow t={key => key} onOpenSubagent={vi.fn()} row={{ ...row,
    isError: true, resultText: "【Check: do not show.】\nFailure" }} />);
  expect(screen.getByText("tool.status.failed")).toBeVisible();
  expect(document.body).not.toHaveTextContent("do not show.");
});

it("终止的任务使用取消标记，不重复报错，完整调用标识仍定位同一运行", () => {
  const open = vi.fn();
  const row = buildToolRows([
    { type: "toolCall", toolName: "Task", id: "t", invocationId: "current", args: { description: "Review" } },
    { type: "toolResult", toolCallId: "t", invocationId: "current", isError: true, outcome: "aborted", content: "Private result" },
  ])[0]!;
  render(<TaskRunProvider sessionId="parent" runs={[run]}>
    <ToolRow row={row} t={key => key} onOpenSubagent={open} />
  </TaskRunProvider>);
  const link = screen.getByTestId("task-run-link");
  expect(link).toHaveTextContent("tool.result.cancelled");
  expect(link).toHaveAccessibleName(/Selected.*ABC1.*tool.result.cancelled/);
  expect(link.querySelector('[data-status="cancelled"]')).toBeTruthy();
  expect(document.body).not.toHaveTextContent(/tool.status.failed|Private result/);
  fireEvent.click(link);
  expect(open).toHaveBeenCalledExactlyOnceWith({ invocationId: "current" });
});

it("旧任务没有回执和真实运行时明确缺失，不标进行中", () => {
  const row = buildToolRows([{
    type: "toolCall", toolName: "Task", id: "t", args: { description: "Review" },
  }])[0]!;
  render(<ToolRow row={row} t={key => key} onOpenSubagent={vi.fn()} />);
  const link = screen.getByTestId("task-run-link");
  expect(link).toHaveAccessibleName(/tool.result.missing/);
  expect(link).toHaveTextContent("tool.result.missing");
  expect(link.querySelector(".task-run-progress")).toBeNull();
});

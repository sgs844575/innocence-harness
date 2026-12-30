// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import { createT } from "../../lib/i18n";
import { ToolTimeline, type ToolRowTarget } from "./ToolRow";
import type { ToolRowModel } from "./toolRows";

afterEach(cleanup);
const t = createT("en-US");
const options = { changes: true, terminal: true, explore: true, repeated: true };
const long = "a".repeat(6_000);
const target: ToolRowTarget = { rowKey: "r.2", sequence: 10, query: "Draft-switch" };
function row(rowKey: string, overrides: Partial<ToolRowModel> = {}): ToolRowModel {
  return {
    id: "reused", invocationId: rowKey, rowKey, toolName: "Bash", running: false, isError: false,
    title: "verify", command: "verify", resultText: "draft-switch failed", verbKey: "tool.verb.bash", ...overrides,
  };
}
const commands = [row("r.1"), row("r.2", { resultText: long + "draft-switch PASSED" })];
const panel = (rows: ToolRowModel[], selected = target) =>
  <><button type="button">other</button><ToolTimeline t={t} rows={rows} grouping={options} target={selected} /></>;

it("精确定位到同名命令的第二次回执和截断位置之后的命中文字", () => {
  const view = render(panel(commands));
  const result = screen.getByTestId("tool-row-result");
  expect(result).toHaveFocus();
  expect(result.closest("[data-row-key]")).toHaveAttribute("data-row-key", "r.2");
  expect(result.textContent).toContain(long + "draft-switch PASSED");
  expect(result.querySelector("mark")).toHaveTextContent("draft-switch");
  expect(result.querySelector("mark")?.closest("pre")).toHaveAttribute("tabindex", "0");
  expect(result).not.toHaveTextContent("failed");
  const other = screen.getByText("other");
  other.focus();
  view.rerender(panel([...commands, row("r.3")], { ...target }));
  expect(other).toHaveFocus();
  fireEvent.click(screen.getByTestId("tool-group-back"));
  view.rerender(panel(commands, { ...target }));
  expect(screen.getByTestId("tool-group-toggle")).toHaveAttribute("aria-expanded", "false");
  view.rerender(panel(commands, { ...target, sequence: 11 }));
  expect(screen.getByTestId("tool-row-result")).toHaveFocus();
});

it("没有、重复和旧行仅有局部编号时不猜测目标，迟到的唯一目标可以定位", () => {
  const view = render(panel([row("other"), row("other2")]));
  expect(screen.getByTestId("tool-group-toggle")).toHaveAttribute("aria-expanded", "false");
  view.rerender(panel([row("r.2"), row("r.2")]));
  expect(screen.getByTestId("tool-group-toggle")).toHaveAttribute("aria-expanded", "false");
  view.rerender(panel([row("r.2", { rowKey: undefined })]));
  expect(screen.getByTestId("tool-row-toggle")).toHaveAttribute("aria-expanded", "false");
  view.rerender(panel([commands[1]!]));
  expect(screen.getByTestId("tool-row-result")).toHaveFocus();
  expect(screen.queryByTestId("tool-group-back")).toBeNull();
});

it("针对普通读取命中只标记字面量，退出后恢复文件内容", () => {
  const file = row("r.2", {
    verbKey: "tool.verb.read", command: undefined, toolName: "Read", title: "notes.md",
    resultText: "Start <b>[a.?]</b> end",
  });
  render(panel([file], { ...target, query: "[a.?]" }));
  const result = screen.getByTestId("tool-row-result");
  expect(result.querySelector("mark")).toHaveTextContent("[a.?]");
  expect(result.querySelector("b")).toBeNull();
  fireEvent.keyDown(result, { key: "Escape" });
  fireEvent.click(screen.getByTestId("tool-row-toggle"));
  expect(screen.getByTestId("tool-row-result").querySelector("mark")).toBeNull();
  expect(screen.getByTestId("tool-row-result").textContent).toContain(file.resultText);
});

it("移除目标时撤下命中标记，保留已展开结果且不改变当前焦点", () => {
  const view = render(panel(commands));
  expect(screen.getByTestId("tool-row-result").querySelector("mark")).toBeTruthy();
  const other = screen.getByText("other");
  other.focus();
  view.rerender(<><button type="button">other</button><ToolTimeline t={t} rows={commands} grouping={options} /></>);
  expect(screen.getByTestId("tool-row-result").querySelector("mark")).toBeNull();
  expect(other).toHaveFocus();
});

it("缺少回执的历史工具不能误作仍在运行，取消不得从结果文本推断", () => {
  const waiting = row("wait", { resultText: undefined, waiting: true });
  render(<ToolTimeline t={t} rows={[waiting, row("old", { isError: true, resultText: "cancelled" })]} grouping={options} />);
  expect(screen.queryByTestId("tool-group-running")).toBeNull();
  expect(screen.queryByTestId("tool-group-cancelled")).toBeNull();
  expect(screen.getByTestId("tool-group-failed")).toHaveTextContent("1 failed");
  fireEvent.click(screen.getByTestId("tool-group-toggle"));
  fireEvent.click(screen.getAllByTestId("tool-row-toggle")[0]!);
  expect(screen.getByTestId("tool-row-result")).toHaveTextContent("No result");
  expect(screen.getByTestId("tool-row-result")).not.toHaveTextContent("Running");
});

it("其他工具按真实名称区分，同名行保留完整原始标题", () => {
  const extension = (key: string) => row(key, {
    toolName: "studio__verify", verbKey: "tool.verb.default", command: undefined, title: "same",
  });
  render(<ToolTimeline t={t} rows={[extension("a"), extension("b")]} grouping={options} />);
  expect(screen.getByTestId("tool-group-toggle")).toHaveTextContent("studio__verify");
  fireEvent.click(screen.getByTestId("tool-group-toggle"));
  expect(screen.getAllByText("same")).toHaveLength(2);
});

// @vitest-environment jsdom
import { useState } from "react";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { enUS, zhCN } from "../../lib/i18n";
import type { CapsuleInput } from "../../state/capsuleRow";
import { AppShell } from "../AppShell";
import { SearchDialog } from "../SearchDialog";
import { CapsuleRow, type CapsuleRowProps } from "./CapsuleRow";

afterEach(cleanup);

const emptyInput: CapsuleInput = {
  todos: { done: 0, total: 0 },
  runs: { running: 0, finished: 0, failed: 0, finishedThisTurn: false },
};

function makeProps(overrides: Partial<CapsuleRowProps> = {}): CapsuleRowProps {
  return {
    t: (key) => zhCN[key] ?? key,
    input: emptyInput,
    runsDetail: { running: [], finished: [] },
    turnStartedAt: 100,
    onOpenDockTab: vi.fn(),
    ...overrides,
  };
}

function renderRow(overrides: Partial<CapsuleRowProps> = {}) {
  return render(<CapsuleRow {...makeProps(overrides)} />);
}

describe("CapsuleRow", () => {
  it("renders nothing and occupies no height for empty activity", () => {
    const { container } = renderRow();
    expect(container.firstChild).toBeNull();
    expect(screen.queryByTestId("capsule-row")).toBeNull();
  });

  it("renders todo, git, and activity capsules in order with localized dynamic labels", () => {
    renderRow({
      input: {
        todos: { done: 2, total: 4 },
        changes: { changedFiles: 3, additions: 12, deletions: 5 },
        runs: { running: 2, finished: 1, failed: 1, finishedThisTurn: false },
      },
    });
    const buttons = screen.getAllByRole("button");
    expect(buttons.map((button) => button.getAttribute("data-capsule"))).toEqual(["todo", "git", "activity"]);
    expect(buttons[0]).toHaveAccessibleName("已完成 2 项，共 4 项");
    expect(buttons[1]).toHaveAccessibleName("3 个文件变更 12 行新增，5 行删除");
    expect(buttons[2]).toHaveAccessibleName("子代理 2 个进行中");
    expect(buttons[2]).toHaveAttribute("aria-description", "1 个失败");
    expect(screen.getByText("处理中")).toBeTruthy();
    expect(screen.getByText("+12")).toBeTruthy();
    expect(screen.getByText("−5")).toBeTruthy();
  });

  it("switches to completed todo and finished activity when the current turn has ended", () => {
    renderRow({
      input: {
        todos: { done: 4, total: 4 },
        runs: { running: 0, finished: 3, failed: 0, finishedThisTurn: false },
      },
      runsDetail: {
        running: [],
        finished: [{ childId: "c1", title: "完成任务", status: "completed", startedAt: 10, endedAt: 120 }],
      },
    });
    expect(screen.getByText("已完成")).toBeTruthy();
    expect(screen.getByText("3 个子代理")).toBeTruthy();
    expect(screen.getByRole("button", { name: "子代理 3 个子代理" })).toBeTruthy();
  });

  it("uses the English dictionary without leaking Chinese copy", () => {
    renderRow({
      t: (key) => enUS[key] ?? key,
      input: {
        todos: { done: 2, total: 4 },
        changes: { changedFiles: 3, additions: 12, deletions: 5 },
        runs: { running: 0, finished: 0, failed: 0, finishedThisTurn: false },
      },
    });
    expect(screen.getByRole("button", { name: "2 of 4 done" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "3 files changed 12 lines added, 5 lines deleted" })).toBeTruthy();
    expect(screen.queryByText("处理中")).toBeNull();
  });

  it("keeps a single popover open and wires aria-expanded/controls, Escape, and outside dismissal", () => {
    renderRow({
      input: {
        todos: { done: 1, total: 2 },
        changes: { changedFiles: 1, additions: 2, deletions: 1 },
        runs: { running: 1, finished: 0, failed: 0, finishedThisTurn: false },
      },
    });
    const todo = screen.getByRole("button", { name: "已完成 1 项，共 2 项" });
    const git = screen.getByRole("button", { name: /1 个文件变更/ });
    expect(todo).toHaveAttribute("aria-controls", screen.getByTestId("capsule-pop-todo").id);

    fireEvent.click(todo);
    expect(todo).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByTestId("capsule-pop-todo").hidden).toBe(false);
    fireEvent.click(git);
    expect(todo).toHaveAttribute("aria-expanded", "false");
    expect(git).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByTestId("capsule-pop-todo").hidden).toBe(true);
    expect(screen.getByTestId("capsule-pop-git").hidden).toBe(false);

    fireEvent.keyDown(document, { key: "Escape" });
    expect(git).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(todo);
    fireEvent.pointerDown(document.body);
    expect(todo).toHaveAttribute("aria-expanded", "false");
  });

  it("closes an open popover when its capsule disappears", () => {
    const props = makeProps({
      input: {
        todos: { done: 0, total: 1 },
        runs: { running: 1, finished: 0, failed: 0, finishedThisTurn: false },
      },
    });
    const view = render(<CapsuleRow {...props} />);
    fireEvent.click(screen.getByRole("button", { name: "子代理 1 个进行中" }));
    expect(screen.getByTestId("capsule-pop-activity").hidden).toBe(false);
    view.rerender(
      <CapsuleRow
        {...props}
        input={{ ...props.input, runs: { running: 0, finished: 0, failed: 0, finishedThisTurn: false } }}
      />,
    );
    expect(screen.getByTestId("capsule-pop-activity").hidden).toBe(true);
  });

  it.each(["file", "all"])("打开审查前收起文件浮层并保留可返回的胶囊按钮（%s）", (entry) => {
    const onOpenDockTab = vi.fn();
    renderRow({
      input: { ...emptyInput, changes: { changedFiles: 1, additions: 1, deletions: 0 } },
      filesDetail: [{ path: "src/a.ts", additions: 1, deletions: 0 }], onOpenDockTab,
    });
    const trigger = screen.getByRole("button", { name: /1 个文件变更/ });
    fireEvent.click(trigger);
    const action = entry === "file" ? screen.getByTitle("src/a.ts") : screen.getByText(zhCN["capsule.git.viewAll"]);
    action.focus();
    fireEvent.click(action);
    expect(onOpenDockTab).toHaveBeenCalledExactlyOnceWith("review");
    expect(trigger).toHaveAttribute("aria-expanded", "false");
    expect(screen.getByTestId("capsule-pop-git").hidden).toBe(true);
    expect(trigger).toHaveFocus();
  });

  it("uses an overlay fade instead of masking capsule text", () => {
    renderRow({
      input: {
        todos: { done: 0, total: 1 },
        runs: { running: 0, finished: 0, failed: 0, finishedThisTurn: false },
      },
    });
    expect(screen.getByTestId("capsule-row").innerHTML).not.toContain("mask-image");
  });

  it("同名任务按所属会话区分，胶囊中查看最近两条归档并精确定位，Esc 和详情入口归焦", () => {
    const history = ["D1", "D2", "D3"].map(childId => ({
      childId, parentSessionId: "p", title: "审阅", summary: "核对文件", shortId: "#" + childId,
      status: "completed" as const, startedAt: 10, endedAt: 50,
    }));
    const onOpenDockTab = vi.fn();
    const props = makeProps({
      input: { ...emptyInput, runs: { running: 0, finished: 3, failed: 0, finishedThisTurn: false } },
      runsDetail: { sessionId: "p", running: [], finished: [
        { ...history[0], title: "其他父会话", parentSessionId: "other" }, ...history,
      ] }, onOpenDockTab,
    });
    const view = render(<CapsuleRow {...props} />);
    const trigger = screen.getByTestId("capsule-activity");
    fireEvent.click(trigger);
    const close = screen.getByTestId("capsule-activity-close");
    expect(close).toHaveFocus();
    expect(screen.queryByText("其他父会话")).toBeNull();
    expect(screen.queryByText("#D3")).toBeNull();
    expect(screen.getAllByText("核对文件")).toHaveLength(2);
    expect(screen.queryByTestId("subagent-stop")).toBeNull();
    fireEvent.keyDown(close, { key: "Tab", shiftKey: true });
    expect(screen.getByTestId("capsule-activity-archive")).toHaveFocus();
    fireEvent.keyDown(document.activeElement!, { key: "Tab" });
    expect(close).toHaveFocus();
    fireEvent.keyDown(close, { key: "Escape", keyCode: 229 });
    expect(close).toHaveFocus();
    fireEvent.keyDown(close, { key: "Escape" });
    expect(trigger).toHaveFocus();
    fireEvent.click(trigger);
    fireEvent.click(screen.getByRole("button", { name: /审阅.*#D2.*已完成.*核对文件/ }));
    expect(onOpenDockTab).toHaveBeenCalledExactlyOnceWith("subagents", { runId: "D2" });
    expect(trigger).toHaveFocus();
    expect(trigger).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(trigger);
    view.rerender(<CapsuleRow {...props} runsDetail={{ ...props.runsDetail, sessionId: "other" }} />);
    expect(trigger).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByTestId("subagent-open")).toBeNull();
  });

  it("控件等待时不可再次停止，拒绝后按当前目标重试，结束后归焦对应归档行", () => {
    const run = { childId: "z", title: "验证员", parentTitle: "正文", shortId: "#7316",
      status: "running" as const, startedAt: 1, canCancel: true };
    const onCancelRun = vi.fn();
    const props = makeProps({ input: { ...emptyInput, runs: { running: 1, finished: 0, failed: 0, finishedThisTurn: false } },
      runsDetail: { running: [run], finished: [] }, onCancelRun });
    const view = render(<CapsuleRow {...props} />);
    fireEvent.click(screen.getByTestId("capsule-activity"));
    fireEvent.click(screen.getByRole("button", { name: /停止 验证员.*#7316.*正文/ }));
    expect(screen.getByTestId("subagent-open")).toHaveFocus();
    view.rerender(<CapsuleRow {...props} runsDetail={{ running: [{ ...run, stopping: true }], finished: [] }} />);
    expect(screen.getByTestId("subagent-stop")).toBeDisabled();
    fireEvent.click(screen.getByTestId("subagent-stop"));
    expect(onCancelRun).toHaveBeenCalledExactlyOnceWith("z");
    view.rerender(<CapsuleRow {...props} runsDetail={{ running: [{ ...run, cancelFailed: true }], finished: [] }} />);
    expect(screen.getByRole("alert")).toHaveTextContent(zhCN["subagent.denyText"]);
    fireEvent.click(screen.getByTestId("subagent-stop"));
    expect(onCancelRun).toHaveBeenCalledTimes(2);
    view.rerender(<CapsuleRow {...props} runsDetail={{ running: [], finished: [{ ...run, status: "cancelled" }] }} />);
    expect(screen.getByTestId("subagent-open")).toHaveFocus();
    expect(screen.queryByTestId("subagent-stop")).toBeNull();
    fireEvent.click(screen.getByTestId("capsule-activity-close"));
    expect(screen.getByTestId("capsule-activity")).toHaveFocus();
  });

  it.each([
    { key: "Tab", shiftKey: false }, { key: "Tab", shiftKey: true }, { key: "Escape", shiftKey: false },
  ])("Ctrl+K 后子代理胶囊让出焦点和按键 $key，Shift=$shiftKey", async ({ key, shiftKey }) => {
    const onClose = vi.fn();
    const props = makeProps({
      input: { ...emptyInput, runs: { running: 1, finished: 0, failed: 0, finishedThisTurn: false } },
      runsDetail: { running: [{ childId: "c", title: "测试", status: "running", startedAt: 1, canCancel: true }], finished: [] },
      onCancelRun: vi.fn(),
    });
    function Host() {
      const [open, setOpen] = useState(false);
      return <>
        <AppShell onOpenSearch={() => setOpen(true)} onNewSession={vi.fn()} sidebar={null}
          titleBar={() => null} main={() => <CapsuleRow {...props} />} />
        <SearchDialog t={props.t} open={open} sessions={[]} onSelect={vi.fn()}
          onClose={() => { onClose(); setOpen(false); }} />
      </>;
    }
    render(<Host />);
    const trigger = screen.getByTestId("capsule-activity");
    fireEvent.click(trigger);
    expect(screen.getByTestId("subagent-stop")).toBeEnabled();
    fireEvent.keyDown(screen.getByTestId("capsule-activity-close"), { key: "k", ctrlKey: true });
    const input = screen.getByRole("textbox");
    await waitFor(() => expect(input).toHaveFocus());
    expect(fireEvent.keyDown(input, { key, shiftKey })).toBe(true);
    expect(onClose).toHaveBeenCalledTimes(key === "Escape" ? 1 : 0);
    expect(trigger).toHaveAttribute("aria-expanded", "false");
    expect(trigger).not.toHaveFocus();
    expect(screen.queryByTestId("subagent-stop")).toBeNull();
    expect(props.onCancelRun).not.toHaveBeenCalled();
  });
});

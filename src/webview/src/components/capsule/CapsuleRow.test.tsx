// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { enUS, zhCN } from "../../lib/i18n";
import type { CapsuleInput } from "../../state/capsuleRow";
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
    expect(buttons[2]).toHaveAccessibleName("活跃中 2");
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
    expect(screen.getByText("已结束")).toBeTruthy();
    expect(screen.getByRole("button", { name: "已结束 3" })).toBeTruthy();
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
    fireEvent.click(screen.getByRole("button", { name: "活跃中 1" }));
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
});

// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { zhCN } from "../../lib/i18n";
import { CapsulePops, type CapsulePopsProps } from "./CapsulePops";

const NOW = new Date("2026-12-25T12:00:00Z").getTime();

function makeProps(overrides: Partial<CapsulePopsProps> = {}): CapsulePopsProps {
  return {
    t: (key) => zhCN[key] ?? key,
    runsDetail: { running: [], finished: [] },
    openKind: "todo",
    position: { left: 0, top: 0 },
    onOpenDockTab: vi.fn(),
    setPopRef: () => {},
    popId: (kind) => `pop-${kind}`,
    ...overrides,
  };
}

function renderPop(overrides: Partial<CapsulePopsProps> = {}) {
  return render(<CapsulePops {...makeProps(overrides)} />);
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("CapsulePops", () => {
  it("renders the shared three-state todo list and keeps an empty list when detail is absent", () => {
    const view = renderPop({
      todosDetail: [
        { content: "完成项", status: "completed" },
        { content: "进行中", status: "in_progress" },
        { content: "未开始", status: "pending" },
      ],
    });
    expect(screen.getAllByRole("listitem").map((item) => item.getAttribute("data-status"))).toEqual([
      "completed",
      "in_progress",
      "pending",
    ]);
    view.rerender(<CapsulePops {...makeProps()} />);
    expect(screen.getByRole("list")).toBeTruthy();
    expect(screen.queryAllByRole("listitem")).toHaveLength(0);
  });

  it("sorts recent files by modification time, limits to five, and keeps the header when empty", () => {
    const files = [
      { path: "src/old.ts", additions: 1, deletions: 0, mtime: 1 },
      { path: "src/new.ts", additions: 2, deletions: 1, mtime: 9 },
      { path: "src/middle.ts", additions: 3, deletions: 2, mtime: 5 },
      { path: "src/second.ts", additions: 4, deletions: 3, mtime: 7 },
      { path: "src/third.ts", additions: 5, deletions: 4, mtime: 3 },
      { path: "src/fourth.ts", additions: 6, deletions: 5, mtime: 2 },
    ];
    const view = renderPop({ openKind: "git", filesDetail: files });
    expect(screen.getByText("最近修改的文件")).toBeTruthy();
    expect(screen.getByTitle("src/new.ts")).toBeTruthy();
    expect(screen.queryByTitle("src/old.ts")).toBeNull();
    expect(screen.getAllByTitle(/src\//)).toHaveLength(5);

    view.rerender(<CapsulePops {...makeProps({ openKind: "git" })} />);
    expect(screen.getByText("最近修改的文件")).toBeTruthy();
    expect(screen.getByRole("button", { name: "查看全部变更" })).toBeTruthy();
    expect(screen.queryAllByTitle(/src\//)).toHaveLength(0);
  });

  it.each([
    { action: "file row", target: () => screen.getByTitle("src/new.ts"), expected: ["review"] },
    { action: "view all", target: () => screen.getByRole("button", { name: "查看全部变更" }), expected: ["review"] },
    { action: "running title", target: () => screen.getByText("运行中任务"), expected: ["subagents", { runId: "live" }] },
    { action: "finished row", target: () => screen.getByText("已完成任务"), expected: ["subagents", { runId: "done" }] },
    { action: "directory", target: () => screen.getByRole("button", { name: /查看全部/ }), expected: ["subagents", { archive: true }] },
    { action: "list", target: () => screen.getByRole("button", { name: "查看运行列表" }), expected: ["subagents"] },
  ])("opens the correct dock view from the $action", ({ target, expected }) => {
    const onOpenDockTab = vi.fn();
    renderPop({
      openKind: expected[0] === "review" ? "git" : "activity",
      filesDetail: [{ path: "src/new.ts", additions: 2, deletions: 1, mtime: 9 }],
      runsDetail: {
        running: [{ childId: "live", title: "运行中任务", status: "running", startedAt: NOW - 47_000 }],
        finished: [{ childId: "done", title: "已完成任务", status: "completed", startedAt: NOW - 60_000, endedAt: NOW - 12 * 60_000 }],
      },
      onOpenDockTab,
    });
    fireEvent.click(target());
    expect(onOpenDockTab).toHaveBeenCalledWith(...expected);
  });

  it("stops only the selected running agent and never offers pause or resume", () => {
    const onCancelRun = vi.fn();
    const onOpenDockTab = vi.fn();
    renderPop({
      openKind: "activity",
      runsDetail: {
        running: [{ childId: "live", title: "运行中任务", status: "running", startedAt: NOW - 47_000, canCancel: true }],
        finished: [],
      },
      onCancelRun,
      onOpenDockTab,
    });
    fireEvent.click(screen.getByRole("button", { name: /停止 运行中任务.*#LIVE/ }));
    expect(onCancelRun).toHaveBeenCalledWith("live");
    expect(onOpenDockTab).not.toHaveBeenCalled();
    expect(screen.queryByText("已暂停")).toBeNull();
    expect(screen.queryByText("恢复")).toBeNull();
    expect(screen.queryByRole("button", { name: /暂停|恢复/ })).toBeNull();
  });

  it("formats all three duration tiers with accessible elapsed labels", () => {
    renderPop({
      openKind: "activity",
      runsDetail: {
        running: [
          { childId: "seconds", title: "秒", status: "running", startedAt: NOW - 47_000 },
          { childId: "minutes", title: "分", status: "running", startedAt: NOW - 134_000 },
          { childId: "hours", title: "时", status: "running", startedAt: NOW - 4_320_000 },
        ],
        finished: [],
      },
    });
    expect(screen.getByTitle("耗时 47 秒")).toHaveTextContent("47 秒");
    expect(screen.getByTitle("耗时 2 分 14 秒")).toHaveTextContent("2 分 14 秒");
    expect(screen.getByTitle("耗时 1 小时 12 分")).toHaveTextContent("1 小时 12 分");
  });

  it("ticks only while the activity popover is open and clears the interval on close and unmount", () => {
    const setIntervalSpy = vi.spyOn(window, "setInterval");
    const clearIntervalSpy = vi.spyOn(window, "clearInterval");
    const props = makeProps({
      openKind: "activity",
      runsDetail: {
        running: [{ childId: "live", title: "运行中任务", status: "running", startedAt: NOW }],
        finished: [],
      },
    });
    const view = render(<CapsulePops {...props} />);
    expect(setIntervalSpy).toHaveBeenCalledWith(expect.any(Function), 1000);
    view.rerender(<CapsulePops {...props} openKind={null} />);
    expect(clearIntervalSpy).toHaveBeenCalledTimes(1);
    view.rerender(<CapsulePops {...props} />);
    view.unmount();
    expect(clearIntervalSpy).toHaveBeenCalledTimes(2);
  });

  it("caps the popover at 60dvh and scrolls its own content", () => {
    renderPop();
    const pop = screen.getByTestId("capsule-pop-todo");
    expect(pop.className).toContain("max-h-[60dvh]");
    expect(pop.className).toContain("overflow-y-auto");
    expect(pop.className).toContain("w-(--layout-capsule-pop-width)");
  });
});

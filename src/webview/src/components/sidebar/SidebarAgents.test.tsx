// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Session } from "../../../../shared/ipc";
import type { SubagentSidebarRow } from "../../state/subagentIdentity";
import { patchUiState } from "../../state/uiState";
import { Sidebar } from "../Sidebar";

afterEach(cleanup);

const t = (key: string) => key === "subagent.agentStatus" ? "{count} agents" : key;
const sessions: Session[] = ["studio", "notes"].map((name, index) => ({
  id: "parent" + index, workspaceRoot: "D:/project/" + name, createdAt: 5, updatedAt: 200 - index,
  title: "Review", messageCount: 2,
}));
const row = (parent: number, id: string, patch: Partial<SubagentSidebarRow> = {}): SubagentSidebarRow => ({
  parentSessionId: "parent" + parent, childId: "run-" + id, name: "Reviewer", shortId: "#" + id,
  summary: "Check changes", phase: "running", statusLabel: "Running", ...patch,
});
const rows = new Map([
  ["parent0", [row(0, "A17B"), row(0, "D3K1", { phase: "queued", statusLabel: "Queued" })]],
  ["parent1", [row(1, "A17B")]],
]);
function sidebar(props: Partial<Parameters<typeof Sidebar>[0]> = {}) {
  return <Sidebar
    t={t} sessions={sessions} subagentRows={rows} onOpenSubagent={vi.fn()} activeId="parent0"
    archived={{}} onSelect={vi.fn()} onNew={vi.fn()} onSearch={vi.fn()} onRestore={vi.fn()} onDelete={vi.fn()}
    onArchive={vi.fn()} onOpenSettings={vi.fn()} onAutomation={vi.fn()} onWorkbench={vi.fn()}
    {...props}
  />;
}
const agents = () => screen.getAllByTestId("sidebar-agent");
const toggles = () => screen.getAllByTestId("sidebar-agent-toggle");

describe("会话下的子代理", () => {
  it("同标题、名称、短号及局部编号也按父会话作用域精确选择", () => {
    const open = vi.fn(), select = vi.fn();
    render(sidebar({ onOpenSubagent: open, onSelect: select,
      selectedSubagent: { parentSessionId: "parent1", childId: "run-A17B" },
    }));
    const [first, queued, other] = agents();
    expect(first).toHaveAccessibleName(/Reviewer.*#A17B.*Running.*Check changes.*studio.*Review/);
    expect(other).toHaveAccessibleName(/Reviewer.*#A17B.*Running.*Check changes.*notes.*Review/);
    expect(queued).toHaveAccessibleName(/Queued/);
    expect(queued).toHaveAttribute("data-phase", "queued");
    expect(first).not.toHaveAttribute("aria-current");
    expect(other).toHaveAttribute("aria-current", "true");
    expect(other).toHaveTextContent("Reviewer");
    expect(other).toHaveTextContent("#A17B");
    expect(other).not.toHaveTextContent("Check changes");
    expect(other).toHaveAttribute("data-child-id", "run-A17B");
    expect(other).toHaveAttribute("data-parent-session-id", "parent1");
    fireEvent.click(other);
    expect(open).toHaveBeenCalledExactlyOnceWith("parent1", "run-A17B", other);
    expect(select).not.toHaveBeenCalled();
    const owner = document.querySelector('[data-sidebar-session-id="parent0"]')!;
    fireEvent.click(owner);
    expect(owner).toHaveAttribute("aria-current", "page");
    expect(select).toHaveBeenCalledExactlyOnceWith("parent0");
    expect(open).toHaveBeenCalledTimes(1);
    expect(document.querySelector("button button")).toBeNull();
  });

  it("折叠只影响当前父会话，标题、增删数、置顶与悬停操作仍独立", () => {
    const select = vi.fn(), archive = vi.fn();
    const view = render(sidebar({ onSelect: select, onArchive: archive, pinned: { parent0: true },
      changesByRoot: { "D:/project/studio": { additions: 7, deletions: 3 } } }));
    const [first, second] = toggles();
    const section = screen.getByText("sidebar.pinned.title").closest("section")!;
    expect(within(section).getAllByTestId("sidebar-agent")).toHaveLength(2);
    expect(first).toHaveAccessibleName(/subagent.hideList.*Review.*2 agents/);
    const list = document.getElementById(first.getAttribute("aria-controls")!)!;
    expect(list).toBeVisible();
    expect(first.closest("li")).toHaveTextContent("+7");
    fireEvent.click(first);
    expect(list).not.toBeVisible();
    expect(first).toHaveAttribute("aria-expanded", "false");
    expect(first).toHaveAccessibleName(/subagent.seeList.*2 agents/);
    expect(first).toHaveTextContent("2");
    expect(second).toHaveAttribute("aria-expanded", "true");
    expect(select).not.toHaveBeenCalled();
    fireEvent.click(within(section).getByRole("button", { name: "sidebar.archive", hidden: true }));
    expect(archive).toHaveBeenCalledExactlyOnceWith("parent0");
    view.rerender(sidebar({ pinned: { parent0: true }, subagentRows: new Map([
      ["parent0", [row(0, "A17B")]], ["parent1", [row(1, "A17B")]],
    ]) }));
    expect(first).toHaveTextContent("1");
    expect(first).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(first);
    expect(list).toBeVisible();
  });

  it.each(["timeline", "groups", "tree"])("切到 %s 只投影可见会话的存活项，不把辅助或错配条目挂入同名会话", mode => {
    if (mode === "timeline") patchUiState({ sidebarLayout: mode });
    if (mode === "groups") patchUiState({ sidebarView: mode });
    const groupActions = {
      createGroup: vi.fn(), moveSession: vi.fn(), moveToTop: vi.fn(), newSessionInGroup: vi.fn(), deleteGroup: vi.fn(),
    };
    render(sidebar({ groupActions, archived: { parent1: true },
      groups: [{ id: "reviewers", name: "Team", collapsed: false, sessionIds: ["parent0"] }],
      subagentRows: new Map([
        ["parent0", [row(0, "A17B"), row(1, "WRONG", { name: "Not mine" })]],
        ["parent1", [row(1, "REAL")]],
        ["aux", [row(2, "OTHER", { parentSessionId: "aux" })]],
      ]),
    }));
    expect(agents()).toHaveLength(1);
    expect(agents()[0]).toHaveTextContent("#A17B");
    expect(toggles()).toHaveLength(1);
    if (mode === "groups") {
      const member = document.querySelector('[data-sidebar-session-id="parent0"]')!;
      expect(member.closest("[draggable=true]")).not.toBeNull();
      expect(agents()[0]!.closest("[draggable=true]")).toBeNull();
      fireEvent.click(screen.getByRole("button", { name: "sidebar.group.remove", hidden: true }));
      expect(groupActions.moveSession).toHaveBeenCalledWith("parent0", null);
    }
  });

  it("超过默认三条的存活父项保持可达，其他项按需展开，收起项目不丢组内折叠", () => {
    const many = Array.from({ length: 6 }, (_, number) => ({
      ...sessions[0]!, id: "parent" + number, title: "Task " + number, updatedAt: 600 - number,
    }));
    render(sidebar({ sessions: many, subagentRows: new Map([["parent5", [row(5, "LAST")]]]) }));
    expect(agents()[0]).toHaveTextContent("#LAST");
    expect(screen.queryByText("Task 4")).toBeNull();
    fireEvent.click(toggles()[0]!);
    fireEvent.click(screen.getByRole("button", { name: /sidebar.collapse studio/ }));
    expect(screen.queryByTestId("sidebar-agent-toggle")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /sidebar.expand studio/ }));
    expect(toggles()[0]).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(screen.getByText("sidebar.showMore"));
    expect(screen.getByText("Task 4")).toBeVisible();
    expect(toggles()).toHaveLength(1);
  });

  it("长名、缺摘要和大量条目不截断可访问名称，状态变化保留目标，失效时只归焦所属父行", () => {
    const display = "运行检查" + "LongName".repeat(50);
    const runs = Array.from({ length: 14 }, (_, index) => row(0, "C" + index, { name: display, summary: "" }));
    const show = (items: SubagentSidebarRow[]) => sidebar({ subagentRows: new Map([["parent0", items]]) });
    const view = render(show(runs));
    expect(agents()).toHaveLength(14);
    const final = agents().at(-1)!;
    expect(final.title).toContain(display);
    expect(final).toHaveAccessibleName(final.title);
    expect(final.title).not.toContain("undefined");
    final.focus();
    view.rerender(show([{ ...runs.at(-1)!, phase: "stopping", statusLabel: "Stopping…" }]));
    expect(final).toHaveFocus();
    expect(final).toHaveAccessibleName(/Stopping…/);
    view.rerender(show([]));
    expect(document.querySelector('[data-sidebar-session-id="parent0"]')).toHaveFocus();
    expect(screen.queryByTestId("sidebar-agent")).toBeNull();
    expect(screen.queryByTestId("sidebar-agent-toggle")).toBeNull();
  });

  it("展开按钮失效也归焦父行，焦点在其他父标题时不抢回", () => {
    const view = render(sidebar());
    toggles()[0]!.focus();
    view.rerender(sidebar({ subagentRows: new Map() }));
    expect(document.querySelector('[data-sidebar-session-id="parent0"]')).toHaveFocus();
    view.rerender(sidebar());
    const next = document.querySelector<HTMLButtonElement>('[data-sidebar-session-id="parent1"]')!;
    next.focus();
    view.rerender(sidebar({ subagentRows: undefined }));
    expect(next).toHaveFocus();
  });
});

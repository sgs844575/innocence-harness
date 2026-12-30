// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Session } from "../../../shared/ipc";
import { loadUiState } from "../state/uiState";
import { Sidebar } from "./Sidebar";

afterEach(() => {
  cleanup();
  localStorage.clear();
});

const t = (key: string) => (key === "changes.lines" ? "{a} lines added, {d} lines deleted" : key);

const sessions: Session[] = [
  { id: "s1", title: "重构页面", createdAt: 10, updatedAt: 200, messageCount: 3, workspaceRoot: "D:/alpha" },
  { id: "s2", title: "修 bug", createdAt: 20, updatedAt: 100, messageCount: 1, workspaceRoot: "" },
];

function renderSidebar(extra: Partial<Parameters<typeof Sidebar>[0]> = {}) {
  return render(
    <Sidebar
      t={t}
      sessions={sessions}
      activeId={null}
      archived={{}}
      onSelect={() => {}}
      onNew={() => {}}
      onDelete={() => {}}
      onArchive={() => {}}
      onRestore={() => {}}
      onOpenSettings={() => {}}
      onSearch={() => {}}
      onAutomation={() => {}}
      onWorkbench={() => {}}
      {...extra}
    />,
  );
}

function openListMenu(): void {
  fireEvent.click(screen.getByRole("button", { name: "sidebar.view" }));
}

function groupActions(overrides: Partial<Parameters<typeof Sidebar>[0]["groupActions"]> = {}) {
  return {
    createGroup: vi.fn(),
    moveSession: vi.fn(),
    moveToTop: vi.fn(),
    newSessionInGroup: vi.fn(),
    deleteGroup: vi.fn(),
    ...overrides,
  };
}

describe("Sidebar", () => {
  it("待处理入口仅在注入时出现，位于新建与自动化之间", () => {
    renderSidebar({ pendingEntry: <button type="button">Needs you</button> });
    const controls = within(screen.getByRole("navigation")).getAllByRole("button");
    expect(controls[0]).toHaveAccessibleName(/sidebar.nav.newChat/);
    expect(controls[1]).toHaveAccessibleName("Needs you");
    expect(controls[2]).toHaveAccessibleName("sidebar.nav.automation");
  });

  it("保留 full-sidebar 契约，导航只列新建任务/自动化/工作台", () => {
    renderSidebar();
    expect(screen.getByTestId("full-sidebar").getAttribute("aria-label")).toBe("sidebar.label");
    const nav = screen.getByRole("navigation");
    expect(within(nav).getByRole("button", { name: /sidebar.nav.newChat/ })).toBeTruthy();
    expect(within(nav).getByRole("button", { name: /sidebar.nav.automation/ })).toBeTruthy();
    expect(within(nav).getByRole("button", { name: /sidebar.nav.workbench/ })).toBeTruthy();
    expect(within(nav).queryByRole("button", { name: /sidebar.nav.search/ })).toBeNull();
    expect(within(nav).getByText("Ctrl+N")).toBeTruthy();
  });

  it("列表头放大镜打开现有会话搜索", () => {
    const onSearch = vi.fn();
    renderSidebar({ onSearch });
    fireEvent.click(screen.getByRole("button", { name: "sidebar.nav.search" }));
    expect(onSearch).toHaveBeenCalledTimes(1);
  });

  it("项目树按项目分组，点击会话选中", () => {
    const onSelect = vi.fn();
    renderSidebar({ onSelect, activeId: "s1" });
    expect(screen.getByText("alpha")).toBeTruthy();
    expect(screen.getByText("sidebar.noProject")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /修 bug/ }));
    expect(onSelect).toHaveBeenCalledWith("s2");
  });

  it("单菜单切换项目/分组/时间线并持久化", () => {
    renderSidebar();
    openListMenu();
    expect(screen.getByRole("button", { name: /sidebar.view.tree/ })).toBeTruthy();
    expect(screen.getByRole("button", { name: /sidebar.view.byGroup/ })).toBeTruthy();
    expect(screen.getByRole("button", { name: /sidebar.view.timeline/ })).toBeTruthy();
    expect(screen.getByText("sidebar.sort")).toBeTruthy();
    expect(screen.getByRole("button", { name: /sidebar.archived/ })).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: /sidebar.view.timeline/ }));
    expect(screen.queryByText("alpha")).toBeNull();
    expect(screen.getByRole("button", { name: /重构页面/ })).toBeTruthy();
    expect(loadUiState().sidebarLayout).toBe("timeline");

    openListMenu();
    fireEvent.click(screen.getByRole("button", { name: /sidebar.view.byGroup/ }));
    expect(loadUiState().sidebarView).toBe("groups");
    expect(screen.getByText("sidebar.ungrouped")).toBeTruthy();

    openListMenu();
    fireEvent.click(screen.getByRole("button", { name: /sidebar.view.tree/ }));
    expect(loadUiState().sidebarView).toBe("projects");
    expect(loadUiState().sidebarLayout).toBe("tree");
    expect(screen.getByText("alpha")).toBeTruthy();
  });

  it("时间线沿用置顶排前，但不渲染全局已置顶分区", () => {
    renderSidebar({ pinned: { s2: true } });
    openListMenu();
    fireEvent.click(screen.getByRole("button", { name: /sidebar.view.timeline/ }));
    const rows = screen.getAllByRole("button", { name: /重构页面|修 bug/ });
    expect(rows[0]?.textContent).toContain("修 bug");
    expect(rows[1]?.textContent).toContain("重构页面");
    expect(screen.queryByRole("heading", { name: "sidebar.pinned.title" })).toBeNull();
    expect(screen.getByRole("button", { name: /修 bug/ }).closest("li")?.getAttribute("data-slot-state")).toBe("pin");
  });

  it("排序切换立即生效并在重挂载后保持", () => {
    const ordered: Session[] = [
      { id: "new", title: "较新创建", createdAt: 300, updatedAt: 100, messageCount: 0, workspaceRoot: "D:/alpha" },
      { id: "old", title: "较旧创建", createdAt: 200, updatedAt: 400, messageCount: 0, workspaceRoot: "D:/alpha" },
    ];
    const first = renderSidebar({ sessions: ordered });
    expect(screen.getByRole("button", { name: /较旧创建/ })).toBeTruthy();
    openListMenu();
    fireEvent.click(screen.getByRole("button", { name: /sidebar.sort.created/ }));
    expect(loadUiState().sidebarSort).toBe("created");
    const rows = screen.getAllByRole("button", { name: /创建/ }).map((button) => button.textContent);
    expect(rows[0]).toContain("较新创建");
    first.unmount();

    renderSidebar({ sessions: ordered });
    openListMenu();
    expect(screen.getByRole("button", { name: /sidebar.sort.created/ }).getAttribute("aria-pressed")).toBe("true");
  });

  it("置顶会话集中到全局已置顶分区且不再出现在原项目/任务分区", () => {
    renderSidebar({ pinned: { s1: true, s2: true } });
    const pinned = screen.getByRole("heading", { name: "sidebar.pinned.title" }).closest("section")!;
    expect(within(pinned).getByRole("button", { name: /重构页面/ })).toBeTruthy();
    expect(within(pinned).getByRole("button", { name: /修 bug/ })).toBeTruthy();
    expect(within(screen.getByText("alpha").closest("section")!).queryByRole("button", { name: /重构页面/ })).toBeNull();
    expect(screen.queryByText("sidebar.noProject")).toBeNull();
    expect(screen.getByText("sidebar.noTasks")).toBeTruthy();
  });

  it("每项目默认三条，显示更多展开全部且当前会话始终可见", () => {
    const many = Array.from({ length: 5 }, (_, index) => ({
      id: `s${index + 1}`,
      title: `任务 ${index + 1}`,
      createdAt: index,
      updatedAt: 500 - index,
      messageCount: 0,
      workspaceRoot: "D:/alpha",
    }));
    renderSidebar({ sessions: many, activeId: "s5" });
    expect(screen.getByRole("button", { name: /任务 1/ })).toBeTruthy();
    expect(screen.getByRole("button", { name: /任务 3/ })).toBeTruthy();
    expect(screen.getByRole("button", { name: /任务 5/ })).toBeTruthy();
    expect(screen.queryByRole("button", { name: /任务 4/ })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "sidebar.showMore" }));
    expect(screen.getByRole("button", { name: /任务 4/ })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "sidebar.showMore" })).toBeNull();
  });

  it("完全没有会话时显示引导与打开项目按钮", () => {
    const onNewProject = vi.fn();
    renderSidebar({ sessions: [], onNewProject });
    expect(screen.getByText("sidebar.emptyLanding.guide")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /project.open/ }));
    expect(onNewProject).toHaveBeenCalledTimes(1);
  });

  it("已置顶与任务分区只在有内容时出现", () => {
    renderSidebar({ sessions: [sessions[0]!] });
    expect(screen.queryByRole("heading", { name: "sidebar.pinned.title" })).toBeNull();
    expect(screen.queryByText("sidebar.noProject")).toBeNull();
    expect(screen.getByText("sidebar.group.projects")).toBeTruthy();
  });

  it("收起全部与展开全部覆盖项目及任务分区", () => {
    renderSidebar();
    fireEvent.click(screen.getByRole("button", { name: "sidebar.collapseAll" }));
    expect(screen.queryByRole("button", { name: /重构页面/ })).toBeNull();
    expect(screen.queryByRole("button", { name: /修 bug/ })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "sidebar.expandAll" }));
    expect(screen.getByRole("button", { name: /重构页面/ })).toBeTruthy();
    expect(screen.getByRole("button", { name: /修 bug/ })).toBeTruthy();
  });

  it("归档菜单切换整列表，恢复与删除动作保持可用", () => {
    const onRestore = vi.fn();
    const onDelete = vi.fn();
    renderSidebar({ archived: { s1: true }, onRestore, onDelete });
    openListMenu();
    fireEvent.click(screen.getByRole("button", { name: /sidebar.archived/ }));
    expect(screen.queryByRole("button", { name: /修 bug/ })).toBeNull();
    expect(screen.getByRole("button", { name: "重构页面" })).toBeTruthy();
    expect(screen.getByText("alpha")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "sidebar.restore" }));
    expect(onRestore).toHaveBeenCalledWith("s1");
    fireEvent.click(screen.getByRole("button", { name: "sidebar.delete" }));
    expect(onDelete).toHaveBeenCalledWith("s1");
    openListMenu();
    fireEvent.click(screen.getByRole("button", { name: /sidebar.archived/ }));
    expect(screen.getByRole("button", { name: /修 bug/ })).toBeTruthy();
  });

  it("归档列表保持调用方传入的原始顺序", () => {
    const archivedSessions = [sessions[1]!, sessions[0]!];
    renderSidebar({ sessions: archivedSessions, archived: { s1: true, s2: true }, pinned: { s1: true } });
    openListMenu();
    fireEvent.click(screen.getByRole("button", { name: /sidebar.archived/ }));
    const rows = screen.getAllByRole("button", { name: /重构页面|修 bug/ });
    expect(rows[0]?.textContent).toContain("修 bug");
    expect(rows[1]?.textContent).toContain("重构页面");
  });

  it("项目行显示增删徽标，当前会话行替换时间，其他会话仍显示时间", () => {
    renderSidebar({
      activeId: "s1",
      changesByRoot: { "D:/alpha": { additions: 128, deletions: 36 } },
    });
    expect(screen.getAllByRole("img", { name: /lines added/ })).toHaveLength(2);
    const activeRow = screen.getByRole("button", { name: /重构页面/ }).closest("li")!;
    expect(within(activeRow).queryByRole("time")).toBeNull();
    expect(within(activeRow).getByText("+128")).toBeTruthy();
    const otherRow = screen.getByRole("button", { name: /修 bug/ }).closest("li")!;
    expect(within(otherRow).getByRole("time")).toBeTruthy();
  });

  it("取不到项目统计时不渲染徽标或会话行增删数", () => {
    renderSidebar({ activeId: "s1", changesByRoot: { "D:/alpha": undefined } });
    expect(screen.queryByRole("img", { name: /lines added/ })).toBeNull();
    expect(within(screen.getByRole("button", { name: /重构页面/ }).closest("li")!).getByRole("time")).toBeTruthy();
  });

  it("项目行悬停动作：项目菜单/浏览文件/新建任务保持可用", () => {
    const onNewTaskInProject = vi.fn();
    const onRevealProject = vi.fn();
    const onOpenProjectFile = vi.fn();
    renderSidebar({ onNewTaskInProject, onRevealProject, onOpenProjectFile });
    fireEvent.click(screen.getByRole("button", { name: "sidebar.project.newTask", hidden: true }));
    expect(onNewTaskInProject).toHaveBeenCalledWith("D:/alpha");
    fireEvent.pointerDown(screen.getByRole("button", { name: "sidebar.project.menu", hidden: true }), { button: 0, ctrlKey: false });
    fireEvent.click(screen.getByText("titlebar.menu.openExplorer"));
    expect(onRevealProject).toHaveBeenCalledWith("D:/alpha");
    fireEvent.click(screen.getByRole("button", { name: "sidebar.project.files", hidden: true }));
    expect(screen.getByRole("button", { name: /sidebar.files.back/ })).toBeTruthy();
    expect(screen.queryByRole("button", { name: /重构页面/ })).toBeNull();
  });

  it("项目与任务分区头分别提供新建项目/新建会话，不再拖拽顶层分组", () => {
    const onNew = vi.fn();
    const onNewProject = vi.fn();
    const { container } = renderSidebar({ onNew, onNewProject });
    expect(screen.getByText("sidebar.group.projects")).toBeTruthy();
    expect(screen.getByText("sidebar.noProject")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "sidebar.group.newSession" }));
    expect(onNew).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole("button", { name: "sidebar.group.newProject" }));
    expect(onNewProject).toHaveBeenCalledTimes(1);
    expect(container.querySelector("button[draggable]")).toBeNull();
  });

  it("分组视图显示分区头、未分组标签与新建分组入口", () => {
    renderSidebar({
      groups: [{ id: "g1", name: "评审", collapsed: false, sessionIds: ["s1"] }],
      groupActions: groupActions(),
    });
    openListMenu();
    fireEvent.click(screen.getByRole("button", { name: /sidebar.view.byGroup/ }));
    expect(screen.getByRole("heading", { name: "sidebar.groups" })).toBeTruthy();
    expect(screen.getByText("评审")).toBeTruthy();
    expect(screen.getByText("sidebar.ungrouped")).toBeTruthy();
    expect(screen.getByRole("button", { name: "sidebar.group.create" })).toBeTruthy();
  });

  it("新建分组弹层保留名称与七色选择", () => {
    const createGroup = vi.fn();
    renderSidebar({ groupActions: groupActions({ createGroup }) });
    openListMenu();
    fireEvent.click(screen.getByRole("button", { name: /sidebar.view.byGroup/ }));
    fireEvent.click(screen.getByRole("button", { name: "sidebar.group.create" }));
    fireEvent.change(screen.getByLabelText("sidebar.group.namePlaceholder"), { target: { value: "前端组" } });
    fireEvent.click(screen.getByRole("button", { name: /sidebar.group.color.red/ }));
    fireEvent.click(screen.getAllByRole("button", { name: "sidebar.group.create" })[1]!);
    expect(createGroup).toHaveBeenCalledWith("前端组", "red");
  });

  it("分组内行动作与空分组提示保持可用", () => {
    const moveToTop = vi.fn();
    const moveSession = vi.fn();
    const newSessionInGroup = vi.fn();
    const deleteGroup = vi.fn();
    renderSidebar({
      groups: [
        { id: "g1", name: "评审", collapsed: false, sessionIds: ["s1"] },
        { id: "g2", name: "空组", collapsed: false, sessionIds: [] },
      ],
      groupActions: groupActions({ moveToTop, moveSession, newSessionInGroup, deleteGroup }),
    });
    openListMenu();
    fireEvent.click(screen.getByRole("button", { name: /sidebar.view.byGroup/ }));
    fireEvent.click(screen.getByRole("button", { name: "sidebar.group.moveToTop", hidden: true }));
    expect(moveToTop).toHaveBeenCalledWith("g1", "s1");
    fireEvent.click(screen.getByRole("button", { name: "sidebar.group.remove", hidden: true }));
    expect(moveSession).toHaveBeenCalledWith("s1", null);
    fireEvent.click(screen.getByRole("button", { name: "sidebar.group.empty" }));
    expect(newSessionInGroup).toHaveBeenCalledWith("g2");
    const reviewSection = screen.getByText("评审").closest("section")!;
    fireEvent.click(within(reviewSection).getByRole("button", { name: "sidebar.group.newSession", hidden: true }));
    expect(newSessionInGroup).toHaveBeenCalledWith("g1");
    fireEvent.click(within(reviewSection).getByRole("button", { name: "sidebar.group.delete", hidden: true }));
    expect(deleteGroup).toHaveBeenCalledWith("g1");
  });

  it("拖拽未分组会话到分组节仍移入分组", () => {
    const moveSession = vi.fn();
    renderSidebar({
      groups: [{ id: "g1", name: "评审", collapsed: false, sessionIds: ["s1"] }],
      groupActions: groupActions({ moveSession }),
    });
    openListMenu();
    fireEvent.click(screen.getByRole("button", { name: /sidebar.view.byGroup/ }));
    const sourceRow = screen.getByRole("button", { name: /修 bug/ }).closest("li")!;
    const targetSection = screen.getByText("评审").closest("section")!;
    const dataTransfer = {
      store: "",
      setData(_type: string, value: string) { this.store = value; },
      getData() { return this.store; },
      types: ["text/plain"],
      effectAllowed: "",
      dropEffect: "",
    };
    fireEvent.dragStart(sourceRow, { dataTransfer });
    fireEvent.dragOver(targetSection, { dataTransfer });
    fireEvent.drop(targetSection, { dataTransfer });
    expect(moveSession).toHaveBeenCalledWith("s2", "g1");
  });

  it("底部用户行与设置入口", () => {
    const onOpenSettings = vi.fn();
    renderSidebar({ onOpenSettings });
    expect(screen.getByText("user.you")).toBeTruthy();
    expect(screen.getByText("sidebar.localMode")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "sidebar.settings" }));
    expect(onOpenSettings).toHaveBeenCalledTimes(1);
  });
});

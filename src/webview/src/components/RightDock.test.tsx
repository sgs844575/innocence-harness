// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { RightDock } from "./RightDock";
import {
  clampDockWidth,
  dockTabTitle,
  relativeTabTime,
  DOCK_MAX_WIDTH,
  DOCK_MIN_WIDTH,
  type DockTabInstance,
} from "../state/dockTabs";
import type { SubagentRun } from "../state/subagentRuns";
import { useState } from "react";
import { useDockFiles } from "../state/useDockFiles";
import type { InnocenceCodeApi, WorkspaceFileContent } from "../../../shared/ipc";
import { contentUrl } from "./composer/AttachmentChips";

afterEach(cleanup);

const t = (key: string) => key;

const subagentsTab: DockTabInstance = { id: "subagents", kind: "subagents", createdAt: 1000 };
const auxTab: DockTabInstance = { id: "aux:sess1", kind: "aux", sessionId: "sess1", createdAt: 2000 };
const auxTab2: DockTabInstance = { id: "aux:sess2", kind: "aux", sessionId: "sess2", createdAt: 3000 };

const baseProps = {
  runs: [] as SubagentRun[],
  renderAuxTab: (tab: DockTabInstance) => <div data-testid="aux-stub">{tab.sessionId}</div>,
  renderReviewTab: () => <div data-testid="review-stub" />,
  renderTerminalTab: (tab: DockTabInstance) => <div data-testid="term-stub">{tab.id}</div>,
  renderBrowserTab: (tab: DockTabInstance) => <div data-testid="browser-stub">{tab.id}</div>,
  onActivateTab: () => {},
  onCloseTab: () => {},
  onNewTab: () => {},
};

const runningRun: SubagentRun = {
  childId: "c1",
  parentSessionId: "s1",
  parentInvocationId: "inv-1",
  agentType: "explore",
  description: "定位 Write 渲染",
  prompt: "去查代码",
  status: "running",
  text: "正在读取文件……",
  entries: [{ kind: "tool", tool: { name: "Read", phase: "call", at: 1100 } }],
  startedAt: 1000,
};

const doneRun: SubagentRun = {
  ...runningRun,
  childId: "c2",
  status: "completed",
  final: "结论全文",
  entries: [
    { kind: "tool", tool: { name: "Read", phase: "call", at: 1100 } },
    { kind: "tool", tool: { name: "Read", phase: "result", isError: false, at: 1200 } },
  ],
  endedAt: 5000,
};

describe("clampDockWidth / relativeTabTime / dockTabTitle", () => {
  it("宽度夹在最小/最大之间并取整", () => {
    expect(clampDockWidth(100)).toBe(DOCK_MIN_WIDTH);
    expect(clampDockWidth(9999)).toBe(DOCK_MAX_WIDTH);
    expect(clampDockWidth(341.6)).toBe(342);
  });

  it("相对时间：刚刚 / N 分钟前 / HH:MM", () => {
    const now = 1_000_000_000_000;
    expect(relativeTabTime(t, now - 30_000, now)).toBe("dock.time.justNow");
    // identity t 无 {n} 占位可替换：校验 minutesAgo 键路径即可。
    expect(relativeTabTime(t, now - 5 * 60_000, now)).toBe("dock.time.minutesAgo");
    expect(relativeTabTime(t, 1000, now)).toBe(new Date(1000).toTimeString().slice(0, 5));
  });

  it("标签标题：子代理/审查/进程用字典键；辅助对话按存活 aux 标签动态编号", () => {
    expect(dockTabTitle(t, subagentsTab, [subagentsTab])).toBe("dock.subagents");
    expect(dockTabTitle(t, { id: "review", kind: "review", createdAt: 1 }, [])).toBe("dock.tile.review");
    expect(dockTabTitle(t, { id: "todo", kind: "todo", createdAt: 1 }, [])).toBe("capsule.process");
    // 单个 aux 默认 1；两个并存按顺序 1/2；关掉第一个后第二个递补为 1。
    expect(dockTabTitle(t, auxTab, [auxTab])).toBe("dock.tile.chat 1");
    expect(dockTabTitle(t, auxTab, [auxTab, auxTab2])).toBe("dock.tile.chat 1");
    expect(dockTabTitle(t, auxTab2, [auxTab, auxTab2])).toBe("dock.tile.chat 2");
    expect(dockTabTitle(t, auxTab2, [auxTab2])).toBe("dock.tile.chat 1");
    // 终端标签用创建时固定的目录名标题，缺省回退字典键。
    expect(dockTabTitle(t, { id: "term_1", kind: "terminal", title: "InnocenceCode", createdAt: 1 }, [])).toBe("InnocenceCode");
    expect(dockTabTitle(t, { id: "term_2", kind: "terminal", createdAt: 2 }, [])).toBe("dock.tile.terminal");
  });

  it("标签标题：文件标签取路径末段，缺载荷回落字典键", () => {
    const fileTab: DockTabInstance = {
      id: "file:src/styles/app.css",
      kind: "file",
      file: { path: "src/styles/app.css" },
      createdAt: 1,
    };
    expect(dockTabTitle(t, fileTab, [fileTab])).toBe("app.css");
    expect(dockTabTitle(t, { id: "file:x", kind: "file", createdAt: 1 }, [])).toBe("dock.tile.file");
  });
});

describe("RightDock 首页（无激活标签）", () => {
  it("打开标签页：辅助对话/子代理/审查/终端/浏览器全部可用", () => {
    const onNewTab = vi.fn();
    render(<RightDock {...baseProps} t={t} tabs={[]} activeTabId={null} onNewTab={onNewTab} />);
    expect(screen.getByText("dock.home.title")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "dock.tile.chat" }));
    expect(onNewTab).toHaveBeenCalledWith("aux");
    fireEvent.click(screen.getByRole("button", { name: "dock.subagents" }));
    expect(onNewTab).toHaveBeenCalledWith("subagents");
    fireEvent.click(screen.getByRole("button", { name: "dock.tile.review" }));
    expect(onNewTab).toHaveBeenCalledWith("review");
    fireEvent.click(screen.getByRole("button", { name: "dock.tile.terminal" }));
    expect(onNewTab).toHaveBeenCalledWith("terminal");
    fireEvent.click(screen.getByRole("button", { name: "dock.tile.browser" }));
    expect(onNewTab).toHaveBeenCalledWith("browser");
  });

  it("拖拽把手：pointerdown 回调给 App", () => {
    const onResizeStart = vi.fn();
    render(<RightDock {...baseProps} t={t} tabs={[]} activeTabId={null} onResizeStart={onResizeStart} />);
    fireEvent.pointerDown(screen.getByTestId("right-dock-resize-handle"), { clientX: 500 });
    expect(onResizeStart).toHaveBeenCalledOnce();
  });
});

describe("RightDock 两行页签头", () => {
  it("第一行是四个固定页签，点击审查/进程/智能体交给宿主打开", () => {
    const onNewTab = vi.fn();
    render(
      <RightDock {...baseProps} t={t} tabs={[subagentsTab, auxTab]} activeTabId="subagents" onNewTab={onNewTab} />,
    );
    const tablist = screen.getByRole("tablist", { name: "dock.tabs.aria" });
    const tabs = within(tablist).getAllByRole("tab");
    expect(tabs.map((tab) => tab.textContent)).toEqual([
      "capsule.changes",
      "capsule.process",
      "capsule.subagents",
      "dock.tile.terminal",
    ]);
    expect(within(tablist).getByRole("tab", { name: "capsule.subagents" }).getAttribute("aria-selected")).toBe("true");
    fireEvent.click(within(tablist).getByRole("tab", { name: "capsule.changes" }));
    fireEvent.click(within(tablist).getByRole("tab", { name: "capsule.process" }));
    expect(onNewTab.mock.calls).toEqual([["review"], ["todo"]]);
  });

  it("固定页签徽标只显示正数，进程 0 不占位", () => {
    render(
      <RightDock {...baseProps} t={t} tabs={[subagentsTab]} activeTabId="subagents"
        badges={{ review: 2, todo: 0, subagents: 0, terminal: 3 }} />,
    );
    expect(screen.getByRole("tab", { name: /capsule.changes/ }).textContent).toContain("2");
    expect(screen.getByRole("tab", { name: "capsule.process" }).textContent).toBe("capsule.process");
    expect(screen.getByRole("tab", { name: "capsule.subagents" }).textContent).toBe("capsule.subagents");
    expect(screen.getByRole("tab", { name: /dock.tile.terminal/ }).textContent).toContain("3");
  });

  it("第二行实例 chip 可激活、关闭，固定页签不重复占实例行", () => {
    const onActivateTab = vi.fn();
    const onCloseTab = vi.fn();
    const fileTab: DockTabInstance = { id: "file:src/styles/app.css", kind: "file", file: { path: "src/styles/app.css" }, createdAt: 5 };
    const browserTab: DockTabInstance = { id: "browser_1", kind: "browser", title: "示例页", createdAt: 6 };
    const terminalTab: DockTabInstance = { id: "term_1", kind: "terminal", title: "项目终端", createdAt: 7 };
    render(
      <RightDock {...baseProps} t={t} tabs={[subagentsTab, auxTab, fileTab, browserTab, terminalTab]}
        activeTabId="aux:sess1" onActivateTab={onActivateTab} onCloseTab={onCloseTab} />,
    );
    fireEvent.click(screen.getByText("app.css"));
    expect(onActivateTab).toHaveBeenCalledWith(fileTab.id);
    const fileChip = screen.getByText("app.css").closest("div")!;
    fireEvent.click(within(fileChip as HTMLElement).getByLabelText("dock.closeTab"));
    expect(onCloseTab).toHaveBeenCalledWith(fileTab.id);
    expect(screen.getByText("示例页")).toBeTruthy();
    expect(screen.getByText("项目终端")).toBeTruthy();
  });

  it("＋ 菜单只保留首页/辅助对话/浏览器，首页回到无激活实例", () => {
    const onNewTab = vi.fn();
    const onShowHome = vi.fn();
    render(
      <RightDock {...baseProps} t={t} tabs={[subagentsTab]} activeTabId="subagents" onNewTab={onNewTab} onShowHome={onShowHome} />,
    );
    fireEvent.click(screen.getByLabelText("dock.home.title"));
    const menu = within(screen.getByRole("dialog"));
    expect(menu.queryByText("dock.tile.review")).toBeNull();
    expect(menu.queryByText("dock.tile.terminal")).toBeNull();
    fireEvent.click(menu.getByText("dock.tile.browser"));
    expect(onNewTab).toHaveBeenCalledWith("browser");
    fireEvent.click(screen.getByLabelText("dock.home.title"));
    fireEvent.click(within(screen.getByRole("dialog")).getByText("dock.home.title"));
    expect(onShowHome).toHaveBeenCalledOnce();
  });

  it("面板关闭钮调用 onCloseDock；未接线时禁用并说明原因", () => {
    const onCloseDock = vi.fn();
    const { rerender } = render(
      <RightDock {...baseProps} t={t} tabs={[subagentsTab]} activeTabId="subagents" onCloseDock={onCloseDock} />,
    );
    fireEvent.click(screen.getByLabelText("dock.close"));
    expect(onCloseDock).toHaveBeenCalledOnce();
    rerender(<RightDock {...baseProps} t={t} tabs={[subagentsTab]} activeTabId="subagents" />);
    expect(screen.getByLabelText("dock.close").hasAttribute("disabled")).toBe(true);
    expect(screen.getByLabelText("dock.close").getAttribute("aria-description")).toBe("dock.tile.unavailable");
  });

  it("终端代理激活最近实例；没有实例时创建首个终端", () => {
    const onActivateTab = vi.fn();
    const onNewTab = vi.fn();
    const first: DockTabInstance = { id: "term_1", kind: "terminal", title: "第一终端", createdAt: 1 };
    const recent: DockTabInstance = { id: "term_2", kind: "terminal", title: "最近终端", createdAt: 2 };
    const { rerender } = render(
      <RightDock {...baseProps} t={t} tabs={[first, recent]} activeTabId={recent.id} activeTerminalId={recent.id}
        onActivateTab={onActivateTab} onNewTab={onNewTab} />,
    );
    fireEvent.click(screen.getByRole("tab", { name: "dock.tile.terminal" }));
    expect(onActivateTab).toHaveBeenCalledWith(recent.id);
    rerender(<RightDock {...baseProps} t={t} tabs={[]} activeTabId={null} onActivateTab={onActivateTab} onNewTab={onNewTab} />);
    fireEvent.click(screen.getByRole("tab", { name: "dock.tile.terminal" }));
    expect(onNewTab).toHaveBeenCalledWith("terminal");
  });
});

describe("RightDock 进程标签", () => {
  it("渲染复用 TodoList 的三态清单与完成计数", () => {
    const todoTab: DockTabInstance = { id: "todo", kind: "todo", createdAt: 1 };
    render(
      <RightDock {...baseProps} t={t} tabs={[todoTab]} activeTabId="todo"
        todos={[
          { content: "读取会话索引", status: "completed" },
          { content: "运行回归测试", status: "in_progress" },
          { content: "提交并验证结果", status: "pending" },
        ]} />,
    );
    expect(screen.getByRole("heading", { name: "capsule.process" })).toBeTruthy();
    expect(screen.getByText("1/3")).toBeTruthy();
    expect(screen.getAllByRole("listitem").map((item) => (item as HTMLElement).dataset.status)).toEqual([
      "completed",
      "in_progress",
      "pending",
    ]);
  });
});

describe("RightDock 子代理标签", () => {
  it("空态文案", () => {
    render(<RightDock {...baseProps} t={t} tabs={[subagentsTab]} activeTabId="subagents" />);
    expect(screen.getByText("dock.empty")).toBeTruthy();
  });

  it("列表视图：运行前缀 + 两行文案 + 无卡片底色的列表行 + 活跃计数", () => {
    const { container } = render(
      <RightDock {...baseProps} t={t} tabs={[subagentsTab]} activeTabId="subagents" runs={[runningRun]} />,
    );
    const row = screen.getByText("定位 Write 渲染").closest("div")!;
    expect(screen.getByText(/capsule\.subagents\.elapsed/)).toBeTruthy();
    expect(screen.queryByText("explore")).toBeNull();
    expect(screen.queryByText(/dock\.status\.running/)).toBeNull();
    expect(container.querySelector(".line-clamp-2")).toBeNull();
    expect(row.className).toContain("min-h-(--space-8)");
    expect(row.className).toContain("text-(length:--font-size-small)");
    expect(row.className).toContain("text-(--color-muted)");
    expect(row.className).not.toContain("bg-(--color-raised)");
    expect(row.className).not.toContain("rounded-(--radius-control)");
    expect(within(screen.getByRole("tab", { name: /capsule.subagents/ })).getByText("1")).toBeTruthy();
  });

  it("运行行唯一控制是停止，回调走 subagent:cancel 宿主入口且没有暂停/恢复", () => {
    const onCancelRun = vi.fn();
    render(
      <RightDock {...baseProps} t={t} tabs={[subagentsTab]} activeTabId="subagents"
        runs={[runningRun]} onCancelRun={onCancelRun} />,
    );
    fireEvent.click(screen.getByRole("button", { name: "capsule.stop 定位 Write 渲染" }));
    expect(onCancelRun).toHaveBeenCalledWith("c1");
    expect(screen.queryByText("capsule.subagents.pause")).toBeNull();
    expect(screen.queryByText(/恢复/)).toBeNull();
  });

  it("列表主视图：只展示进行中的子代理（倒序），终态全部收进「查看全部」行", () => {
    const oldRunning: SubagentRun = { ...runningRun, childId: "c_older", description: "较早存活", startedAt: 1000 };
    const newRunning: SubagentRun = { ...runningRun, childId: "c_newer", description: "较新存活", startedAt: 2000 };
    const oldDone: SubagentRun = { ...doneRun, childId: "d_older", description: "较早完成", startedAt: 3000 };
    const newFailed: SubagentRun = {
      ...doneRun,
      childId: "d_newer",
      description: "较新失败",
      status: "failed",
      final: undefined,
      error: "出错了",
      startedAt: 4000,
    };
    render(
      <RightDock {...baseProps} t={t} tabs={[subagentsTab]} activeTabId="subagents"
        runs={[oldRunning, oldDone, newRunning, newFailed]} />,
    );
    expect(screen.getByText("dock.subagents.runningGroup")).toBeTruthy();
    // 终态不出现在主列表，也不出该组标题。
    expect(screen.queryByText("dock.subagents.completedGroup")).toBeNull();
    expect(screen.queryByText("较早完成")).toBeNull();
    expect(screen.queryByText("较新失败")).toBeNull();
    // 组内倒序：较新存活在较早存活之前。
    const order = [screen.getByText("较新存活"), screen.getByText("较早存活")];
    expect(order[0]!.compareDocumentPosition(order[1]!) & 4).toBeTruthy();
    // 「查看全部」行携带终态计数 2。
    const viewAll = screen.getByRole("button", { name: /dock\.subagents\.viewAll/ });
    expect(viewAll.textContent).toContain("2");
    expect(viewAll.className).toContain("text-(--color-accent)");
  });

  it("「查看全部」进入归档视图：终态倒序（含各自状态标），返回钮回主列表", () => {
    const onSubagentsArchive = vi.fn();
    const oldDone: SubagentRun = { ...doneRun, childId: "d_older", description: "较早完成", startedAt: 3000 };
    const newFailed: SubagentRun = {
      ...doneRun,
      childId: "d_newer",
      description: "较新失败",
      status: "failed",
      final: undefined,
      error: "出错了",
      startedAt: 4000,
    };
    const { rerender } = render(
      <RightDock {...baseProps} t={t} tabs={[subagentsTab]} activeTabId="subagents"
        runs={[runningRun, oldDone, newFailed]} subagentsArchive={false} onSubagentsArchive={onSubagentsArchive} />,
    );
    fireEvent.click(screen.getByRole("button", { name: /dock\.subagents\.viewAll/ }));
    expect(onSubagentsArchive).toHaveBeenCalledWith(true);
    // 归档视图：终态倒序（新→旧），失败/完成各自状态标在行内。
    rerender(
      <RightDock {...baseProps} t={t} tabs={[subagentsTab]} activeTabId="subagents"
        runs={[runningRun, oldDone, newFailed]} subagentsArchive onSubagentsArchive={onSubagentsArchive} />,
    );
    expect(screen.getByText("dock.subagents.completedGroup")).toBeTruthy();
    // 主列表的运行组标题不再渲染（归档视图不混排存活行）。
    expect(screen.queryByText("dock.subagents.runningGroup")).toBeNull();
    expect(screen.queryByText("定位 Write 渲染")).toBeNull();
    const order = [screen.getByText("较新失败"), screen.getByText("较早完成")];
    expect(order[0]!.compareDocumentPosition(order[1]!) & 4).toBeTruthy();
    const failedRow = screen.getByText("较新失败").closest("div")!;
    const completedRow = screen.getByText("较早完成").closest("div")!;
    expect(within(failedRow).getByText(/dock\.status\.failed.*time\./)).toBeTruthy();
    expect(within(completedRow).getByText(/dock\.status\.completed.*time\./)).toBeTruthy();
    expect(screen.queryByText("explore")).toBeNull();
    fireEvent.click(screen.getByLabelText("dock.back"));
    expect(onSubagentsArchive).toHaveBeenCalledWith(false);
  });

  it("主列表无进行中运行时给空态提示；完全无运行给整体空态", () => {
    const { rerender } = render(
      <RightDock {...baseProps} t={t} tabs={[subagentsTab]} activeTabId="subagents" runs={[doneRun]} />,
    );
    // 只有终态：主列表空态提示 + 「查看全部」入口。
    expect(screen.getByText("dock.subagents.liveEmpty")).toBeTruthy();
    expect(screen.getByRole("button", { name: /dock\.subagents\.viewAll/ })).toBeTruthy();
    rerender(<RightDock {...baseProps} t={t} tabs={[subagentsTab]} activeTabId="subagents" runs={[]} />);
    // 完全无运行：整体空态，无「查看全部」。
    expect(screen.getByText("dock.empty")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /dock\.subagents\.viewAll/ })).toBeNull();
  });

  it("点击卡片进入对话视图；对话视图含 Markdown 正文 + prompt + 工具轨迹，返回钮回列表", () => {
    const onSelect = vi.fn();
    const { container } = render(
      <RightDock {...baseProps} t={t} tabs={[subagentsTab]} activeTabId="subagents"
        runs={[doneRun]} selectedChildId="c2" onSelect={onSelect} />,
    );
    expect(container.textContent).toContain("结论全文");
    expect(screen.getByText("去查代码")).toBeTruthy();
    const elapsed = screen.getByText(/capsule\.subagents\.elapsed/);
    expect(elapsed.className).toContain("text-(length:--font-size-meta)");
    expect(screen.queryByText(/dock\.status\.completed/)).toBeNull();
    // 工具轨迹动词走 i18n（verbKeyFor），不再裸显原始工具名。
    expect(screen.getByText("tool.verb.read")).toBeTruthy();
    expect(screen.queryByText("Read")).toBeNull();
    fireEvent.click(screen.getByLabelText("dock.back"));
    expect(onSelect).toHaveBeenCalledWith(null);
  });

  it("工具轨迹：动词 + 参数摘要；点击行展开结果摘录", () => {
    const run: SubagentRun = {
      ...doneRun,
      entries: [
        { kind: "tool", tool: { name: "Grep", phase: "call", title: "pairedRunTools", at: 1100 } },
        { kind: "tool", tool: { name: "Grep", phase: "result", isError: false, result: "src/a.ts:10", at: 1200 } },
      ],
    };
    render(
      <RightDock {...baseProps} t={t} tabs={[subagentsTab]} activeTabId="subagents" runs={[run]} selectedChildId="c2" />,
    );
    expect(screen.getByText("tool.verb.grep")).toBeTruthy();
    expect(screen.getByText("pairedRunTools")).toBeTruthy();
    // acc-panel 为 CSS 高度动画（内容常驻 DOM），展开态经 aria-expanded 断言；
    // 结果摘录在 DOM 中且点击后行进入展开态。
    const row = screen.getByRole("button", { name: /tool\.verb\.grep/ });
    expect(row.getAttribute("aria-expanded")).toBe("false");
    expect(screen.getByText("src/a.ts:10")).toBeTruthy();
    fireEvent.click(row);
    expect(row.getAttribute("aria-expanded")).toBe("true");
  });

  it("对话视图与主聊天同语言：思考幽灵行 + 等待行 + prompt hover 复制", () => {
    const thinkingRun: SubagentRun = {
      ...runningRun,
      text: "",
      entries: [{ kind: "thinking", text: "先看入口" }],
    };
    const { rerender } = render(
      <RightDock {...baseProps} t={t} tabs={[subagentsTab]} activeTabId="subagents" runs={[thinkingRun]} selectedChildId="c1" />,
    );
    // 运行中无正文：thinking 幽灵行 live（渐变「正在思考」+ 尾随预览；
    // 预览与展开全文常驻 DOM，用 getAllByText 断言存在）。
    expect(screen.getByText("chat.thinking.live")).toBeTruthy();
    expect(screen.getAllByText(/先看入口/).length).toBeGreaterThan(0);
    // prompt 用户气泡渲染，hover 复制钮存在（aria-label 用 chat.copy 键）。
    expect(screen.getByText("去查代码")).toBeTruthy();
    expect(screen.getByLabelText("chat.copy")).toBeTruthy();
    rerender(
      <RightDock {...baseProps} t={t} tabs={[subagentsTab]} activeTabId="subagents"
        runs={[{ ...runningRun, entries: [], text: "" }]} selectedChildId="c1" />,
    );
    // 无思考无工具无正文的空等：轮换耐心提示的等待行。
    expect(screen.getByTestId("chat-waiting")).toBeTruthy();
  });

  it("运行空档（末段非思考、无流式正文）也显示等待提示，且不带转圈加载", () => {
    const toolTailRun: SubagentRun = {
      ...runningRun,
      text: "",
      entries: [{ kind: "tool", tool: { name: "Read", phase: "call", at: 1100 } }],
    };
    const { container } = render(
      <RightDock {...baseProps} t={t} tabs={[subagentsTab]} activeTabId="subagents" runs={[toolTailRun]} selectedChildId="c1" />,
    );
    const waiting = screen.getByTestId("chat-waiting");
    expect(waiting.textContent).toBe("chat.waiting.0");
    // 子代理会话的等待行只留轮换文案，无 animate-spin 转圈图标。
    expect(waiting.querySelector(".animate-spin")).toBeNull();
    expect(container.querySelector(".stream-caret")).toBeNull();
  });

  it("思考分段：工具活动打断的思考各成幽灵行，与工具组按事件顺序穿插", () => {
    const run: SubagentRun = {
      ...doneRun,
      entries: [
        { kind: "thinking", text: "第一段思考" },
        { kind: "tool", tool: { name: "Read", phase: "call", at: 1100 } },
        { kind: "tool", tool: { name: "Read", phase: "result", isError: false, at: 1200 } },
        { kind: "thinking", text: "第二段思考" },
      ],
    };
    render(<RightDock {...baseProps} t={t} tabs={[subagentsTab]} activeTabId="subagents" runs={[run]} selectedChildId="c2" />);
    // 已完成：两段思考各渲染一行「思考」标签（不再并成一行）。
    const labels = screen.getAllByText("chat.thinking.label");
    expect(labels.length).toBe(2);
    // 顺序：段一 → 工具动词 → 段二（文档顺序断言穿插关系）。
    const order = [screen.getAllByText("第一段思考")[0]!, screen.getByText("tool.verb.read"), screen.getAllByText("第二段思考")[0]!];
    for (let index = 0; index < order.length - 1; index += 1) {
      expect(order[index]!.compareDocumentPosition(order[index + 1]!) & 4).toBeTruthy();
    }
  });

  it("续跑 prompt 条目渲染为用户气泡（与初始 prompt 同形态）", () => {
    const run: SubagentRun = {
      ...doneRun,
      prompt: "初次任务",
      entries: [
        { kind: "thinking", text: "首段思考" },
        { kind: "prompt", text: "继续任务" },
      ],
    };
    render(<RightDock {...baseProps} t={t} tabs={[subagentsTab]} activeTabId="subagents" runs={[run]} selectedChildId="c2" />);
    expect(screen.getByText("初次任务")).toBeTruthy();
    expect(screen.getByText("继续任务")).toBeTruthy();
  });

  it("对话视图失败态：错误块 + 运行时长头部", () => {
    const { container } = render(
      <RightDock {...baseProps} t={t} tabs={[subagentsTab]} activeTabId="subagents"
        runs={[{ ...doneRun, childId: "c3", status: "failed", final: undefined, error: "模型失败" }]}
        selectedChildId="c3" />,
    );
    expect(container.textContent).toContain("模型失败");
    expect(screen.getByText(/capsule\.subagents\.elapsed/)).toBeTruthy();
  });

  it("正文按段与工具轨迹穿插（text 条目），末个正文帧带 hover 复制 + 时间戳", () => {
    const run: SubagentRun = {
      ...doneRun,
      closedTextLength: 7,
      entries: [
        { kind: "text", text: "先说两句" },
        { kind: "tool", tool: { name: "Read", phase: "call", title: "a.ts", args: { file_path: "src/a.ts" }, at: 1100 } },
        { kind: "tool", tool: { name: "Read", phase: "result", isError: false, at: 1200 } },
        { kind: "text", text: "下一段" },
      ],
    };
    const { container } = render(
      <RightDock {...baseProps} t={t} tabs={[subagentsTab]} activeTabId="subagents" runs={[run]} selectedChildId="c2" />,
    );
    // 正文段与工具动词按文档顺序穿插；旧档案的末尾整段正文（final）不再出现。
    const order = [screen.getByText("先说两句"), screen.getByText("tool.verb.read"), screen.getByText("下一段")];
    for (let index = 0; index < order.length - 1; index += 1) {
      expect(order[index]!.compareDocumentPosition(order[index + 1]!) & 4).toBeTruthy();
    }
    expect(container.textContent).not.toContain("结论全文");
    // 末个正文帧的 hover 复制钮复制该块文本（另有 prompt 气泡的复制钮，共两个）。
    const copies = screen.getAllByLabelText("chat.copy");
    expect(copies.length).toBe(2);
    expect(container.querySelector("time")).toBeTruthy();
  });

  it("段间距节奏与主时间线一致：轮内 16px（mt-4），prompt 气泡相邻 32px（mt-8）", () => {
    const run: SubagentRun = {
      ...doneRun,
      prompt: "初次任务",
      entries: [
        { kind: "thinking", text: "想一想" },
        { kind: "tool", tool: { name: "Read", phase: "call", at: 1100 } },
        { kind: "tool", tool: { name: "Read", phase: "result", isError: false, at: 1200 } },
        { kind: "text", text: "阶段结论" },
        { kind: "prompt", text: "继续任务" },
        { kind: "thinking", text: "再想想" },
      ],
    };
    const { container } = render(
      <RightDock {...baseProps} t={t} tabs={[subagentsTab]} activeTabId="subagents" runs={[run]} selectedChildId="c2" />,
    );
    // 会话列：初始 prompt 气泡（无包装）+ 每个 chunk 的间距包装层。
    const children = [...container.querySelector(".px-3.py-4")!.children];
    expect(children[0]!.className).not.toContain("mt-");
    expect(children[1]!.className).toContain("mt-8"); // 思考（跟在初始 prompt 气泡后）
    expect(children[2]!.className).toContain("mt-4"); // 工具组
    expect(children[3]!.className).toContain("mt-4"); // 正文段
    expect(children[4]!.className).toContain("mt-8"); // 续跑 prompt 气泡
    expect(children[5]!.className).toContain("mt-8"); // 思考（跟在续跑 prompt 气泡后）
  });

  it("运行中的未闭合正文尾部渲染为流式帧（流式光标），思考不再 live", () => {
    const run: SubagentRun = {
      ...runningRun,
      text: "已闭合段未闭合尾",
      closedTextLength: 4,
      entries: [
        { kind: "thinking", text: "先看入口" },
        { kind: "text", text: "已闭合段" },
      ],
    };
    const { container } = render(
      <RightDock {...baseProps} t={t} tabs={[subagentsTab]} activeTabId="subagents" runs={[run]} selectedChildId="c1" />,
    );
    expect(screen.getByText("已闭合段")).toBeTruthy();
    expect(container.textContent).toContain("未闭合尾");
    expect(container.querySelector(".stream-caret")).toBeTruthy();
    // 有未闭合尾部时等待行与思考 live 标签都不出现。
    expect(screen.queryByTestId("chat-waiting")).toBeNull();
    expect(screen.queryByText("chat.thinking.live")).toBeNull();
  });

  it("富工具行：args 投影产出文件名/±计数，文件簇点击经 onOpenFile 打开 dock 文件标签", () => {
    const onOpenFile = vi.fn();
    const run: SubagentRun = {
      ...doneRun,
      entries: [
        {
          kind: "tool",
          tool: { name: "Edit", phase: "call", title: "a.ts", args: { file_path: "D:/x/src/a.ts", old_string: "a\nb", new_string: "a\nc\nd" }, at: 1100 },
        },
        { kind: "tool", tool: { name: "Edit", phase: "result", isError: false, at: 1200 } },
      ],
    };
    render(
      <RightDock {...baseProps} t={t} tabs={[subagentsTab]} activeTabId="subagents"
        runs={[run]} selectedChildId="c2" onOpenFile={onOpenFile} />,
    );
    expect(screen.getByText("tool.verb.edit")).toBeTruthy();
    expect(screen.getByText("+3")).toBeTruthy();
    expect(screen.getByText("−2")).toBeTruthy();
    fireEvent.click(screen.getByLabelText("tool.openFile"));
    expect(onOpenFile).toHaveBeenCalledWith(
      expect.objectContaining({ filePath: "D:/x/src/a.ts", verbKey: "tool.verb.edit" }),
    );
  });

  it("selectedChildId 无匹配运行时回落到列表主视图", () => {
    render(
      <RightDock {...baseProps} t={t} tabs={[subagentsTab]} activeTabId="subagents"
        runs={[runningRun]} selectedChildId="missing" />,
    );
    expect(screen.getByText("定位 Write 渲染")).toBeTruthy();
    expect(screen.queryByLabelText("dock.back")).toBeNull();
  });
});

describe("RightDock 辅助对话标签", () => {
  it("经 renderAuxTab 注入会话内容", () => {
    render(<RightDock {...baseProps} t={t} tabs={[auxTab]} activeTabId="aux:sess1" />);
    expect(screen.getByTestId("aux-stub").textContent).toBe("sess1");
  });
});

describe("RightDock 审查标签", () => {
  it("经 renderReviewTab 注入审查内容", () => {
    render(
      <RightDock {...baseProps} t={t}
        tabs={[{ id: "review", kind: "review", createdAt: 1 }]} activeTabId="review" />,
    );
    expect(screen.getByTestId("review-stub")).toBeTruthy();
  });
});

describe("RightDock 文件标签", () => {
  it("从项目打开文件后可切换到同路径的读取快照，旧请求不能覆盖快照", async () => {
    const previewRef = { key: `sha256:${"b".repeat(64)}`, mediaType: "image/png", byteLength: 300 };
    let finish!: (result: WorkspaceFileContent) => void;
    const readWorkspaceFile = vi.fn(() => new Promise<WorkspaceFileContent>((resolve) => { finish = resolve; }));
    window.innocencecode = { readWorkspaceFile } as unknown as InnocenceCodeApi;
    function Host() {
      const [tabs, setTabs] = useState<DockTabInstance[]>([]);
      const [active, setActive] = useState<string | null>(null);
      const { openProjectFile, openDockFile } = useDockFiles(setTabs, setActive, () => {});
      return <>
        <button onClick={() => openProjectFile("/repo", "image.png")}>tree</button>
        <button onClick={() => openDockFile({
          id: "r", toolName: "Read", verbKey: "tool.verb.read", title: "image.png", filePath: "/repo/image.png",
          running: false, isError: false, previewRef, resultText: "Read image.",
        })}>snapshot</button>
        <RightDock {...baseProps} t={t} tabs={tabs} activeTabId={active} />
      </>;
    }
    try {
      const { container } = render(<Host />);
      fireEvent.click(screen.getByText("tree"));
      expect(screen.getByRole("status")).toHaveTextContent("sidebar.files.loading");
      fireEvent.click(screen.getByText("snapshot"));
      finish({ content: "stale", truncated: false, binary: false });
      const image = await screen.findByAltText("image.png");
      fireEvent.load(image);
      expect(image).toHaveAttribute("src", contentUrl(previewRef.key));
      expect(image).toHaveClass("object-contain");
      expect(container.querySelector("pre, code")).toBeNull();
      expect(screen.queryByText("stale")).toBeNull();
      expect(screen.queryByText("Read image.")).toBeNull();
      expect(readWorkspaceFile).toHaveBeenCalledTimes(1);
      fireEvent.error(image);
      expect(screen.getByText("tool.imageUnavailable")).toBeVisible();
    } finally {
      delete (window as { innocencecode?: unknown }).innocencecode;
    }
  });

  it("表格快照显示实际表格，失败和不支持的文件各自提示", async () => {
    const previewRef = { key: `sha256:${"a".repeat(64)}`, mediaType: "application/vnd.innocenceharness.preview+json", byteLength: 100 };
    const readDocumentPreview = vi.fn(async () => ({
      kind: "table", truncated: false, sheets: [{ name: "清单", rows: [["数量", "21"]] }],
    }));
    window.innocencecode = { readDocumentPreview } as unknown as InnocenceCodeApi;
    const dock = (file: DockTabInstance["file"]) => <RightDock {...baseProps} t={t} activeTabId="a"
      tabs={[{ id: "a", kind: "file", createdAt: 1, file }]} />;
    try {
      const { rerender } = render(dock({ path: "list.xlsx", previewRef }));
      expect(await screen.findByRole("table", { name: "清单" })).toHaveTextContent("数量21");
      expect(readDocumentPreview).toHaveBeenCalledWith(previewRef.key);
      rerender(dock({ path: "locked.doc", previewRef: null }));
      expect(screen.getByRole("status")).toHaveTextContent("tool.documentUnavailable");
      rerender(dock({ path: "data.bin", status: "unsupported" }));
      expect(screen.getByRole("status")).toHaveTextContent("tool.fileUnsupported");
    } finally {
      delete (window as { innocencecode?: unknown }).innocencecode;
    }
  });

  const diffTab: DockTabInstance = {
    id: "file:src/styles/app.css",
    kind: "file",
    file: { path: "src/styles/app.css", diff: { removed: "旧行", added: "新行" } },
    createdAt: 1,
  };

  it("修改内容载荷：路径头 + 红绿 diff 行块", () => {
    const { container } = render(<RightDock {...baseProps} t={t} tabs={[diffTab]} activeTabId={diffTab.id} />);
    expect(screen.getByTitle("src/styles/app.css")).toBeTruthy();
    expect(screen.getByText("旧行")).toBeTruthy();
    expect(screen.getByText("新行")).toBeTruthy();
    expect(container.querySelector(".diff-line-del")).toBeTruthy();
    expect(container.querySelector(".diff-line-add")).toBeTruthy();
  });

  it("原文载荷：渲染读取结果；空载荷给「无输出」", () => {
    const textTab: DockTabInstance = {
      id: "file:src/a.ts",
      kind: "file",
      file: { path: "src/a.ts", originalText: "文件正文" },
      createdAt: 2,
    };
    const { rerender } = render(<RightDock {...baseProps} t={t} tabs={[textTab]} activeTabId={textTab.id} />);
    expect(screen.getByText("文件正文")).toBeTruthy();
    rerender(
      <RightDock {...baseProps} t={t}
        tabs={[{ id: "file:src/b.ts", kind: "file", file: { path: "src/b.ts" }, createdAt: 3 }]}
        activeTabId="file:src/b.ts" />,
    );
    expect(screen.getByText("tool.status.empty")).toBeTruthy();
  });

  it("读取结果文件标签复用代码主题，并服从关闭行号设置", async () => {
    const textTab: DockTabInstance = {
      id: "file:src/a.ts",
      kind: "file",
      file: { path: "src/a.ts", originalText: "8\tconst answer = 42;", numbered: true },
      createdAt: 2,
    };
    const { container } = render(
      <RightDock
        {...baseProps}
        t={t}
        tabs={[textTab]}
        activeTabId={textTab.id}
        code={{ light: "one-light", dark: "dracula", lineNumbers: false }}
      />,
    );
    await waitFor(() => {
      expect(container.querySelector('[data-streamdown="code-block"]')?.getAttribute("data-language")).toBe("typescript");
      expect(container.querySelector("pre span span")?.getAttribute("style")).toContain("--shiki-dark");
    }, { timeout: 30_000 });
    expect(container.querySelector("code")?.className).not.toContain("counter-reset");
    expect(container.textContent).not.toContain("8\t");
  }, 60_000);
});

describe("RightDock 终端标签", () => {
  const terminalTab: DockTabInstance = { id: "term_1", kind: "terminal", title: "InnocenceCode", cwd: "D:/proj", createdAt: 4 };

  it("经 renderTerminalTab 注入终端内容；标题取目录名", () => {
    render(<RightDock {...baseProps} t={t} tabs={[terminalTab]} activeTabId="term_1" />);
    expect(screen.getByTestId("term-stub")).toBeTruthy();
    expect(screen.getAllByText("InnocenceCode").length).toBeGreaterThan(0);
  });

  it("aux/terminal 标签常驻挂载：非激活仅隐藏，内容不卸载", () => {
    const { rerender } = render(
      <RightDock {...baseProps} t={t} tabs={[auxTab, terminalTab]} activeTabId="aux:sess1" />,
    );
    // 两个内容都在文档中（常驻），终端容器隐藏。
    const termStub = screen.getByTestId("term-stub");
    const auxStub = screen.getByTestId("aux-stub");
    expect(termStub.parentElement?.className).toContain("hidden");
    expect(auxStub.parentElement?.className).not.toContain("hidden");
    // 切到终端标签：可见性翻转，两者仍挂载。
    rerender(<RightDock {...baseProps} t={t} tabs={[auxTab, terminalTab]} activeTabId="term_1" />);
    expect(screen.getByTestId("term-stub").parentElement?.className).not.toContain("hidden");
    expect(screen.getByTestId("aux-stub").parentElement?.className).toContain("hidden");
  });
});

describe("RightDock 浏览器标签", () => {
  const browserTab: DockTabInstance = { id: "browser_1", kind: "browser", title: "示例页", createdAt: 5 };

  it("经 renderBrowserTab 注入内容；标题取页面回写值", () => {
    render(<RightDock {...baseProps} t={t} tabs={[browserTab]} activeTabId="browser_1" />);
    expect(screen.getByTestId("browser-stub")).toBeTruthy();
    expect(screen.getAllByText("示例页").length).toBeGreaterThan(0);
  });

  it("favicon 存在时 chip 显示图标图片", () => {
    const { container } = render(
      <RightDock {...baseProps} t={t}
        tabs={[{ ...browserTab, favicon: "data:image/png;base64,x" }]} activeTabId="browser_1" />,
    );
    expect(container.querySelector("img[src^='data:image']")).toBeTruthy();
  });

  it("非激活浏览器标签用 invisible 常驻（不卸载访客插件）", () => {
    render(<RightDock {...baseProps} t={t} tabs={[auxTab, browserTab]} activeTabId="aux:sess1" />);
    const wrapper = screen.getByTestId("browser-stub").parentElement!;
    expect(wrapper.className).toContain("invisible");
    expect(wrapper.className).not.toContain("hidden");
  });
});

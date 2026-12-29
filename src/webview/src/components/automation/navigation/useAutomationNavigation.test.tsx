// @vitest-environment jsdom
import { useState } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { AutomationRunLocation } from "../../../../../shared/automationIpc";
import type { ChatMessage } from "../../../../../shared/ipc";
import { createT } from "../../../lib/i18n";
import { loadUiState, patchUiState, UI_STATE_KEY } from "../../../state/uiState";
import { AppShell } from "../../AppShell";
import type { AutomationJump } from "../contracts";
import { AutomationRunHeader } from "./AutomationRunHeader";
import { useGuardedView } from "./useGuardedView";
import { useAutomationNavigation, verifiedDestination } from "./useAutomationNavigation";

const turn = {
  kind: "turn", sessionId: "old", messageId: "response", turn: 3,
  fileCount: 1, partial: true, changes: "files",
} as const;
const task = { kind: "task", sessionId: "old", taskId: "original", routeId: "route" } as const;
const jump: AutomationJump = { id: "rule", runId: "run", location: turn, mode: "review" };
const locate = vi.fn<() => Promise<AutomationRunLocation>>();
const openTurn = vi.fn();
const newChat = vi.fn();
const openTask = vi.fn();
const t = createT("zh-CN");

beforeEach(() => {
  patchUiState({ shellView: "automation" });
  vi.stubGlobal("innocencecode", { locateAutomationRun: locate });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.resetAllMocks();
  localStorage.removeItem(UI_STATE_KEY);
});

function Screen({ next = jump }: { next?: AutomationJump }) {
  const nav = useGuardedView();
  const [loaded, setLoaded] = useState(false);
  const [activeId, setActiveId] = useState("other");
  const [review, setReview] = useState(false);
  const [revision, setRevision] = useState(0);
  const [messages, setMessages] = useState<ChatMessage[]>([
    { id: "response", role: "assistant", parts: [], createdAt: 12 },
  ]);
  const link = useAutomationNavigation({
    activeId, view: nav.view, ready: loaded, messages, revision,
    selectSession: (id) => nav.setView("chat", () => setActiveId(id)),
    openHistory: () => nav.setView("automation"),
    closeDock: () => setReview(false), openTurn,
    openReview: () => { openTask(); setReview(true); },
    reviewActive: review, turnSequence: 0,
  });
  return <>
    <div>{nav.view}/{activeId}</div>
    <div>{link.initialHistoryId ?? "list"}</div>
    {link.task && <div>Current task {link.task.taskId}</div>}
    {link.origin && <AutomationRunHeader origin={link.origin} t={t} />}
    <button onClick={() => link.navigate(next)}>jump</button>
    <button onClick={() => setLoaded(true)}>ready</button>
    <button onClick={() => setActiveId("new")}>leave</button>
    <button onClick={() => setReview(false)}>close</button>
    <button onClick={() => setRevision(revision + 1)}>rewrite</button>
    <button onClick={() => setMessages([])}>remove</button>
  </>;
}
function click(name: string) {
  fireEvent.click(screen.getByRole("button", { name }));
}

it("切到原会话且历史就绪后再次核对运行，定位一次，能返回原任务历史", async () => {
  locate.mockResolvedValue({ ...turn, turn: 4 });
  render(<Screen />);
  click("jump");
  expect(screen.getByText("chat/old")).toBeTruthy();
  expect(locate).not.toHaveBeenCalled();
  expect(openTurn).not.toHaveBeenCalled();
  click("ready");
  await screen.findByText("第 4 轮");
  expect(locate).toHaveBeenCalledExactlyOnceWith("rule", "run");
  expect(openTurn).toHaveBeenCalledExactlyOnceWith("response", screen.getByRole("button", { name: "返回运行历史" }));
  click("remove");
  expect(screen.getByRole("status")).toHaveTextContent("无法核实");
  expect(openTurn).toHaveBeenCalledOnce();
  click("返回运行历史");
  expect(screen.getByText("automation/old")).toBeTruthy();
  expect(screen.getByText("rule")).toBeTruthy();
});

it("只跳转原消息时不会自动打开右栏", async () => {
  locate.mockResolvedValue(turn);
  render(<Screen next={{ ...jump, mode: "chat" }} />);
  click("jump");
  click("ready");
  await screen.findByText("第 3 轮");
  expect(openTurn).not.toHaveBeenCalled();
  expect(openTask).not.toHaveBeenCalled();
});

it.each(["leave", "返回运行历史", "remove", "rewrite"])("读取期间 %s 后迟到的旧回执不抢焦点、不打开审查", async (action) => {
  let finish!: (value: AutomationRunLocation) => void;
  locate.mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }))
    .mockResolvedValueOnce({ kind: "unavailable", reason: "missing" });
  render(<Screen />);
  click("jump");
  click("ready");
  click(action);
  await act(async () => finish(turn));
  expect(openTurn).not.toHaveBeenCalled();
  expect(screen.queryByText("第 3 轮")).toBeNull();
  if (action === "leave") expect(screen.queryByText("返回运行历史")).toBeNull();
});

it("服务拒绝时停在核验失败提示，保留返回入口", async () => {
  locate.mockRejectedValue(new Error("private"));
  render(<Screen />);
  click("jump");
  click("ready");
  await waitFor(() => expect(screen.getByRole("status")).toHaveTextContent("无法核实"));
  expect(screen.queryByText(/private/)).toBeNull();
  expect(openTurn).not.toHaveBeenCalled();
  expect(screen.getByRole("button", { name: "返回运行历史" })).toHaveFocus();
});

it("任务审查独立于普通轮次，关掉后可以重开，离开目标即移除", async () => {
  locate.mockResolvedValue(task);
  render(<Screen next={{ ...jump, location: task }} />);
  click("jump");
  click("ready");
  await screen.findByText("Current task original");
  expect(openTurn).not.toHaveBeenCalled();
  click("close");
  expect(screen.queryByText("Current task original")).toBeNull();
  click("打开任务审查");
  expect(openTask).toHaveBeenCalledTimes(2);
  click("leave");
  expect(screen.queryByText("Current task original")).toBeNull();
});

it("只允许可证实的目标，防止改绑、换路由或丢失文件时误用普通工作区", () => {
  const fromTask = { ...jump, location: task };
  for (const fresh of [task, { ...turn, sessionId: "other" }, { ...turn, messageId: "new" },
    { ...turn, changes: "unverified" as const }, { ...turn, changes: "empty" as const }]) {
    expect(verifiedDestination(jump, fresh)).toBeNull();
  }
  expect(verifiedDestination(fromTask, { ...task, routeId: "new" })).toBeNull();
  expect(verifiedDestination(fromTask, { ...task, taskId: "new" })).toBeNull();
  expect(verifiedDestination({ ...fromTask, mode: "chat" }, task)).toBeNull();
});

it("新建快捷键必须把会话改变与切页绑定在同一次离开确认里", () => {
  const guard = vi.fn<(proceed: () => void) => void>();
  function Editor() {
    const { view, guardRef, setView } = useGuardedView();
    guardRef.current = guard;
    return <AppShell titleBar={() => null} sidebar={null} main={() => <div>{view}</div>}
      view={view} onOpenSearch={vi.fn()} onViewChange={setView} onNewSession={() => setView("chat", newChat)} />;
  }
  render(<Editor />);
  fireEvent.keyDown(window, { ctrlKey: true, key: "n", isComposing: true });
  expect(guard).not.toHaveBeenCalled();
  fireEvent.keyDown(window, { ctrlKey: true, key: "n" });
  expect(guard).toHaveBeenCalledOnce();
  expect(screen.getByText("automation")).toBeTruthy();
  expect(newChat).not.toHaveBeenCalled();
  expect(loadUiState().shellView).toBe("automation");
  act(() => guard.mock.calls[0]![0]());
  expect(newChat).toHaveBeenCalledOnce();
  expect(loadUiState().shellView).toBe("chat");
});

it.each(["success", "fail", "other", "input"])("分组创建期间保留当前页面，回执为 %s 时按最新操作决定导航", async mode => {
  let finish!: () => void;
  const result = new Promise<void>(resolve => { finish = resolve; });
  const select = vi.fn();
  const report = vi.fn();
  function Pending() {
    const { openCreated, view, setView } = useGuardedView();
    return <>
      <div>{view}</div>
      <button onClick={() => openCreated(async () => {
        await result;
        if (mode === "fail") throw Error("failure");
        return select;
      }, report)}>create</button>
      <button onClick={() => setView("settings")}>other</button>
      <input />
    </>;
  }
  render(<Pending />);
  click("create");
  expect(screen.getByText("automation")).toBeVisible();
  if (mode === "other") click("other");
  if (mode === "input") fireEvent.input(screen.getByRole("textbox"), { target: { value: "still here" } });
  await act(async () => finish());
  expect(select).toHaveBeenCalledTimes(mode === "success" ? 1 : 0);
  expect(report).toHaveBeenCalledTimes(mode === "fail" ? 1 : 0);
  expect(screen.getByText(mode === "success" ? "chat" : mode === "other" ? "settings" : "automation")).toBeVisible();
});

it("离开后持续按键和双击不作用到已恢复的输入或发送按钮，新的操作不受影响", () => {
  const send = vi.fn();
  function Landing() {
    const { view, setView } = useGuardedView();
    return <AppShell titleBar={() => null} sidebar={null} onOpenSearch={vi.fn()} onNewSession={vi.fn()}
      view={view} main={() => view === "automation" ? <button onClick={() => setView("chat")}>discard</button> : <>
        <textarea autoFocus defaultValue="Saved suggestion" onKeyDown={(event) => {
          if (event.key === "Enter") send();
        }} />
        <button onClick={() => send()}>send</button><button onClick={() => setView("automation")}>back</button>
      </>} />;
  }
  render(<Landing />);
  const leave = screen.getByText("discard");
  fireEvent.keyDown(leave, { key: "Enter" });
  fireEvent.click(leave);
  const field = screen.getByRole("textbox");
  expect(field).toHaveFocus();
  fireEvent.keyDown(field, { key: "Enter", repeat: true });
  expect(send).not.toHaveBeenCalled();
  fireEvent.keyUp(field, { key: "Enter" });
  fireEvent.keyDown(field, { key: "Enter" });
  expect(send).toHaveBeenCalledOnce();
  click("back");
  fireEvent.click(screen.getByText("discard"), { detail: 1 });
  fireEvent.click(screen.getByText("send"), { detail: 2 });
  expect(send).toHaveBeenCalledOnce();
  fireEvent.click(screen.getByText("send"), { detail: 1 });
  expect(send).toHaveBeenCalledTimes(2);
});

it.each(["sidebar", "search"])("从 %s 长按进入会话，下一次按键释放前不激活输入框", (entry) => {
  const send = vi.fn();
  function OutsideMain() {
    const { view, setView } = useGuardedView();
    return <AppShell view={view} titleBar={() => null} onOpenSearch={vi.fn()} onNewSession={vi.fn()}
      sidebar={<button onClick={() => setView("chat")}>create</button>}
      overlay={view === "automation" ? <div role="dialog">
        <input aria-label="find" onKeyDown={event => { if (event.key === "Enter") setView("chat"); }} />
      </div> : null}
      main={() => view === "chat" ? <textarea aria-label="draft" autoFocus onKeyDown={() => send()} /> : null} />;
  }
  render(<OutsideMain />);
  const target = entry === "sidebar" ? screen.getByText("create") : screen.getByLabelText("find");
  fireEvent.keyDown(target, { key: "Enter" });
  if (entry === "sidebar") fireEvent.click(target);
  const draft = screen.getByLabelText("draft");
  fireEvent.keyDown(draft, { key: "Enter", repeat: true });
  expect(send).not.toHaveBeenCalled();
  fireEvent.keyUp(draft, { key: "Enter" });
  fireEvent.keyDown(draft, { key: "Enter" });
  expect(send).toHaveBeenCalledOnce();
});

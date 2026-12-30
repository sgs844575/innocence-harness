// @vitest-environment jsdom
import { useLayoutEffect, useRef, useState } from "react";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AppShell } from "../AppShell";

const initialWidth = window.innerWidth;
const t = (key: string) => key;
function width(value: number) {
  Object.defineProperty(window, "innerWidth", { configurable: true, writable: true, value });
  fireEvent(window, new Event("resize"));
}
afterEach(() => { cleanup(); width(initialWidth); });
const button = (label: string) => screen.getByRole("button", { name: label });
const get = (id: string) => screen.getByTestId(id);

function Fixture({ active = true, send = vi.fn(), prompt = false, preserve = false }:
  { active?: boolean; send?: () => void; prompt?: boolean; preserve?: boolean }) {
  const [open, setOpen] = useState(false);
  const [detail, setDetail] = useState(false);
  const show = () => { setOpen(true); setDetail(true); };
  const heading = useRef<HTMLHeadingElement>(null);
  useLayoutEffect(() => {
    if (detail) heading.current?.focus();
  }, [detail]);
  const close = () => { setOpen(false); if (!preserve) setDetail(false); };
  return <AppShell
    t={t} onNewSession={send} onOpenSearch={send}
    titleBar={nav => <>
      <button onClick={nav.toggleSidebar}>Toggle</button>
      <button onClick={show}>Other title control</button>
    </>}
    main={() => <>
      <button onClick={send}>Send</button>
      <button data-testid="task-run-link" onClick={show}>Task</button>
      <button data-testid="capsule-activity" onClick={show}>Capsule</button>
    </>}
    sidebar={dismiss => <>
      <button data-sidebar-session-id="p1">Parent</button>
      {active && <button data-testid="sidebar-agent" data-parent-session-id="p1" data-child-id="c1"
        onClick={() => { dismiss(); show(); }}>Child</button>}
      <button>Last</button>
    </>}
    dockOpen={open} onCloseAgentDrawer={close}
    dock={<section data-testid="subagent-dock" data-session-id="p1" onKeyDown={event => {
      if (event.key === "Escape" && detail && !event.repeat && !event.nativeEvent.isComposing) {
        event.preventDefault();
        setDetail(false);
        event.currentTarget.querySelector("button")?.focus();
      }
    }}>
      <button data-testid="right-dock-close" onClick={close}>Close</button>
      {detail && <h3 data-testid="subagent-detail-title" data-child-id="c1" tabIndex={-1} ref={heading}>Details</h3>}
      <button data-testid="subagent-stop" onClick={send}>Stop</button>
    </section>}
    overlay={prompt && <div role="dialog" aria-label="Request"><button>Cancel</button></div>}
  />;
}

function activate(node: HTMLElement) { node.focus(); fireEvent.click(node, { detail: 1 }); }
function escape(node = document.activeElement!) { fireEvent.keyDown(node, { key: "Escape" }); }

describe("左侧导航抽屉", () => {
  it("宽窗左栏缩至 760px 时恢复到开关，焦点原在别处时保持不动", () => {
    width(761);
    render(<Fixture />);
    get("sidebar-agent").focus();
    width(760);
    expect(button("Toggle")).toHaveFocus();
    width(761);
    button("Send").focus();
    width(760);
    expect(button("Send")).toHaveFocus();
  });

  it.each([390, 480, 760])("%ipx 初次开只聚焦关闭按钮，背景不可达，Tab 双向循环，Esc 和遮罩归焦开关", value => {
    width(value);
    const send = vi.fn();
    render(<Fixture send={send} />);
    const trigger = button("Toggle");
    activate(trigger);
    const panel = screen.getByRole("dialog", { name: "subagent.navOpen" });
    expect(panel).toHaveAttribute("aria-modal", "true");
    expect(trigger.closest("[inert]")).not.toBeNull();
    expect(screen.getByText("Other title control").closest("[inert]")).not.toBeNull();
    expect(screen.getByRole("main")).toHaveAttribute("inert");
    const close = get("sidebar-drawer-close");
    expect(close).toHaveFocus();
    const last = within(panel).getByText("Last");
    fireEvent.keyDown(close, { key: "Tab", shiftKey: true });
    expect(last).toHaveFocus();
    fireEvent.keyDown(last, { key: "Tab" });
    expect(close).toHaveFocus();
    fireEvent.keyDown(close, { key: "Escape", isComposing: true });
    fireEvent.keyDown(close, { key: "Escape", repeat: true });
    expect(close).toHaveFocus();
    escape();
    expect(trigger).toHaveFocus();
    expect(screen.queryByTestId("sidebar-drawer")).toBeNull();
    activate(trigger);
    fireEvent.click(get("sidebar-drawer-shade"), { detail: 1 });
    fireEvent.click(screen.getByText("Send"), { detail: 2 });
    expect(send).not.toHaveBeenCalled();
    expect(trigger).toHaveFocus();
    fireEvent.click(screen.getByText("Send"), { detail: 1 });
    expect(send).toHaveBeenCalledOnce();
  });

  it("左侧跳转到详情，切换遮罩，焦点到详情标题，两次取消依次回列表和原侧栏开关", () => {
    width(480);
    render(<Fixture />);
    const trigger = button("Toggle");
    activate(trigger);
    activate(get("sidebar-agent"));
    expect(screen.queryByTestId("sidebar-drawer-shade")).toBeNull();
    expect(get("agent-drawer-shade")).toHaveAttribute("aria-hidden", "true");
    expect(screen.getByRole("dialog", { name: "subagent.agents" })).toHaveAttribute("aria-modal", "true");
    expect(screen.getByText("Child").closest("[inert]")).not.toBeNull();
    expect(get("subagent-detail-title")).toHaveFocus();
    escape();
    expect(button("Close")).toHaveFocus();
    expect(get("dock-drawer")).toHaveAttribute("data-state", "open");
    escape();
    expect(get("dock-drawer")).toHaveAttribute("inert");
    expect(trigger).toHaveFocus();
  });

  it("嵌套弹层优先，对话期间不漏到下层或误关左侧", () => {
    width(480);
    const view = render(<Fixture />);
    activate(button("Toggle"));
    view.rerender(<Fixture prompt />);
    escape(button("Cancel"));
    expect(get("sidebar-drawer-close")).toBeVisible();
    view.rerender(<Fixture />);
    activate(get("sidebar-drawer-close"));
    expect(button("Toggle")).toHaveFocus();
  });
});

describe("子代理面板进入和退出", () => {
  it.each(["sidebar-agent", "task-run-link"])("并排模式再次从 %s 访问同一详情，已挂载的标题仍获得焦点", entry => {
    width(1360);
    render(<Fixture preserve />);
    const opener = get(entry);
    activate(opener);
    const heading = get("subagent-detail-title");
    expect(heading).toHaveFocus();
    activate(get("right-dock-close"));
    expect(opener).toHaveFocus();
    activate(opener);
    expect(heading).toHaveFocus();
    activate(opener);
    expect(heading).toHaveFocus();
  });

  it.each([761, 1084])("%ipx 不离开抽屉，保留标题焦点，当前运行若已完成则返回父会话", value => {
    width(value);
    const view = render(<Fixture />);
    const parent = screen.getByText("Parent");
    activate(get("sidebar-agent"));
    expect(get("subagent-detail-title")).toHaveFocus();
    expect(screen.getByRole("main")).toHaveAttribute("inert");
    expect(parent.closest("[inert]")).not.toBeNull();
    expect(screen.getByText("Other title control").closest("[inert]")).not.toBeNull();
    const start = get("right-dock-close");
    const end = get("subagent-stop");
    start.focus();
    fireEvent.keyDown(start, { key: "Tab", shiftKey: true });
    expect(end).toHaveFocus();
    fireEvent.keyDown(end, { key: "Tab" });
    expect(start).toHaveFocus();
    view.rerender(<Fixture active={false} />);
    activate(start);
    expect(parent).toHaveFocus();
    expect(screen.getByRole("main")).not.toHaveAttribute("inert");
  });

  it("桌面并排保留其他控件与正常 Tab，Esc 只在右侧响应，明确关闭回到子项", () => {
    width(1085);
    render(<Fixture />);
    const child = get("sidebar-agent");
    activate(child);
    expect(screen.queryByTestId("agent-drawer-shade")).toBeNull();
    expect(screen.getByRole("main")).not.toHaveAttribute("inert");
    expect(fireEvent.keyDown(button("Stop"), { key: "Tab" })).toBe(true);
    escape();
    button("Send").focus();
    escape();
    expect(button("Close")).toBeVisible();
    activate(button("Close"));
    expect(child).toHaveFocus();
  });

  it.each(["task-run-link", "capsule-activity"])("%s 入场后跨两个断点，关闭回原入口且穿透第二击不触发后方动作", opener => {
    width(1360);
    const send = vi.fn();
    render(<Fixture send={send} />);
    const trigger = get(opener);
    activate(trigger);
    width(1084);
    width(480);
    expect(get("dock-drawer")).toHaveAttribute("aria-modal", "true");
    expect(get("subagent-detail-title")).toHaveFocus();
    fireEvent.click(get("agent-drawer-shade"), { detail: 1 });
    fireEvent.click(button("Send"), { detail: 2 });
    expect(send).not.toHaveBeenCalled();
    expect(trigger).toHaveFocus();
  });

  it("详情退回清单后，子弹层、输入法与长按均不关闭抽屉", () => {
    width(768);
    const view = render(<Fixture />);
    activate(get("task-run-link"));
    escape();
    view.rerender(<Fixture prompt />);
    escape(button("Cancel"));
    expect(get("agent-drawer-shade")).toBeVisible();
    view.rerender(<Fixture />);
    for (const props of [{ isComposing: true }, { repeat: true }, { keyCode: 229 }]) {
      fireEvent.keyDown(button("Close"), { key: "Escape", ...props });
    }
    expect(get("agent-drawer-shade")).toBeVisible();
    escape(button("Close"));
    expect(get("task-run-link")).toHaveFocus();
  });

  it("首击与按住的按键不能触发新位置的停止操作，松开后的独立动作有效", () => {
    width(900);
    const send = vi.fn();
    render(<Fixture send={send} />);
    const child = get("sidebar-agent");
    fireEvent.keyDown(child, { key: "Enter" });
    activate(child);
    const next = get("subagent-stop");
    expect(fireEvent.keyDown(next, { key: "Enter", repeat: true })).toBe(false);
    fireEvent.keyUp(next, { key: "Enter" });
    fireEvent.click(next, { detail: 2 });
    expect(send).not.toHaveBeenCalled();
    fireEvent.click(next, { detail: 1 });
    expect(send).toHaveBeenCalledOnce();
    fireEvent.click(next, { detail: 2 });
    expect(send).toHaveBeenCalledOnce();
    fireEvent.click(next, { detail: 0 });
    expect(send).toHaveBeenCalledTimes(2);
  });
});

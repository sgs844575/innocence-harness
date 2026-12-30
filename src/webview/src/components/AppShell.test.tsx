// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AppShell, type AppShellNav } from "./AppShell";

const originalInnerWidth = window.innerWidth;

afterEach(() => {
  cleanup();
  Object.defineProperty(window, "innerWidth", { configurable: true, writable: true, value: originalInnerWidth });
});

function setViewportWidth(width: number): void {
  Object.defineProperty(window, "innerWidth", { configurable: true, writable: true, value: width });
  fireEvent(window, new Event("resize"));
}

function renderShell(extra: Partial<Parameters<typeof AppShell>[0]> = {}) {
  return render(
    <AppShell
      onNewSession={() => {}}
      onOpenSearch={() => {}}
      titleBar={(nav: AppShellNav) => (
        <button type="button" onClick={nav.toggleSidebar}>toggle-sidebar</button>
      )}
      sidebar={<div>sidebar-content</div>}
      main={() => <div>main-content</div>}
      {...extra}
    />,
  );
}

describe("AppShell", () => {
  it("预算面板打开时拦截会改变视图的快捷键，关闭后立即恢复", () => {
    const onNewSession = vi.fn();
    const onOpenWorkspace = vi.fn();
    const onOpenSearch = vi.fn();
    renderShell({ onNewSession, onOpenWorkspace, onOpenSearch });
    const modal = render(<div role="dialog" data-budget-dialog=""><input /></div>);
    const press = (target: HTMLElement) => {
      for (const key of ["k", "o", "n"]) {
        const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true,
          ctrlKey: key !== "k", metaKey: key === "k" });
        expect(fireEvent(target, event)).toBe(false);
      }
    };
    press(screen.getByRole("textbox"));
    for (const open of [onNewSession, onOpenWorkspace, onOpenSearch]) expect(open).not.toHaveBeenCalled();
    modal.unmount();
    press(document.body);
    for (const open of [onNewSession, onOpenWorkspace, onOpenSearch]) expect(open).toHaveBeenCalledTimes(1);
  });

  it("展开时主区使用令牌描边、框阴影与 6px 左下圆角", () => {
    renderShell();
    const main = screen.getByRole("main");
    expect(main.className).toContain("border-x-[length:var(--layout-frame-border-width)]");
    expect(main.className).toContain("border-b-[length:var(--layout-frame-border-width)]");
    expect(main.className).toContain("border-(--color-border)");
    expect(main.className).toContain("shadow-(--shadow-frame)");
    expect(main.className).toContain("rounded-bl-(--radius-shell)");
    expect(screen.getByText("sidebar-content").parentElement?.className).toContain("w-(--layout-sidebar-width)");
  });

  it("展开态在 ≤760px 将侧栏宽度归零并去掉主区框", () => {
    renderShell();
    const sidebarColumn = screen.getByText("sidebar-content").parentElement?.parentElement as HTMLElement;
    expect(sidebarColumn.className).toContain("w-(--layout-sidebar-width)");
    expect(sidebarColumn.className).toContain("[@media(max-width:760px)]:w-0");
    const main = screen.getByRole("main");
    expect(main.className).toContain("[@media(max-width:760px)]:rounded-none");
    expect(main.className).toContain("[@media(max-width:760px)]:border-0");
    expect(main.className).toContain("[@media(max-width:760px)]:shadow-none");
  });

  it.each([480, 760])("%ipx 可临时展开侧栏访问权限设置，关闭后恢复开关焦点和宽屏偏好", (width) => {
    setViewportWidth(1084);
    renderShell({ sidebar: (dismiss) => <button onClick={dismiss}>权限与安全</button> });
    const toggle = screen.getByRole("button", { name: "toggle-sidebar" });
    const entry = screen.getByText("权限与安全");
    const column = entry.parentElement!.parentElement!;
    expect(column).not.toHaveAttribute("inert");
    setViewportWidth(width);
    expect(column).toHaveAttribute("inert");
    toggle.focus();
    fireEvent.click(toggle);
    expect(column).not.toHaveAttribute("inert");
    expect(column.className).toContain("absolute");
    expect(column.className).not.toContain("w-0");
    entry.focus();
    fireEvent.keyDown(entry, { key: "Escape" });
    expect(column).toHaveAttribute("inert");
    expect(toggle).toHaveFocus();
    fireEvent.click(toggle);
    fireEvent.click(entry);
    expect(column).toHaveAttribute("inert");
    fireEvent.click(toggle);
    setViewportWidth(761);
    expect(column.className).not.toContain("absolute");
    expect(column).not.toHaveAttribute("inert");
    setViewportWidth(width);
    expect(column).toHaveAttribute("inert");
  });

  it("折叠后主区去描边、阴影与圆角，侧栏宽度归零", () => {
    renderShell();
    fireEvent.click(screen.getByRole("button", { name: "toggle-sidebar" }));
    const main = screen.getByRole("main");
    expect(main.className).toContain("border-0");
    expect(main.className).toContain("shadow-none");
    expect(main.className).toContain("rounded-none");
    expect(main.className).not.toContain("--layout-frame-border-width");
    expect(main.className).not.toContain("--shadow-frame");
    expect(main.className).not.toContain("[@media(max-width:760px)]:");
    const sidebarColumn = screen.getByText("sidebar-content").parentElement?.parentElement as HTMLElement;
    expect(sidebarColumn.className).toContain("w-0");
    expect(sidebarColumn.className).not.toContain("[@media(max-width:760px)]:");
  });

  it("1084px 使用右侧抽屉，1085px 恢复并排且不挤压主区", () => {
    setViewportWidth(1084);
    renderShell({ dock: <div data-testid="dock-content">dock</div>, dockOpen: true, dockWidth: 340 });
    const drawer = screen.getByTestId("dock-drawer");
    expect(drawer).toHaveAttribute("data-state", "open");
    expect(drawer.className).toContain("drawer-in");
    expect(drawer.className).toContain("absolute");
    expect(drawer.className).toContain("translate-x-0");
    expect(screen.getByRole("main").className).toContain("flex-1");

    setViewportWidth(1085);
    expect(screen.queryByTestId("dock-drawer")).toBeNull();
    expect(screen.getByTestId("dock-content").parentElement?.parentElement).toHaveStyle({ width: "340px" });
  });

  it("关闭的抽屉不接收指针或键盘焦点，卸载时移除 resize 监听", () => {
    setViewportWidth(800);
    const removeListener = vi.spyOn(window, "removeEventListener");
    const view = renderShell({ dock: <div>dock</div>, dockOpen: false });
    const drawer = screen.getByTestId("dock-drawer");
    expect(drawer).toHaveAttribute("data-state", "closed");
    expect(drawer).toHaveAttribute("inert");
    expect(drawer.className).toContain("pointer-events-none");
    expect(drawer.className).toContain("translate-x-full");
    view.unmount();
    expect(removeListener).toHaveBeenCalledWith("resize", expect.any(Function));
    removeListener.mockRestore();
  });
});

it("辅助原卡所在抽屉限制焦点，输入法、弹层或已消费的取消键不关闭抽屉", () => {
  setViewportWidth(760);
  const close = vi.fn();
  renderShell({ dock: <button type="button">Auxiliary</button>, dockOpen: true, onCloseRequestDrawer: close });
  const key = screen.getByText("Auxiliary");
  expect(screen.getByRole("main", { hidden: true })).toHaveAttribute("inert");
  expect(fireEvent.keyDown(key, { key: "Tab" })).toBe(false);
  fireEvent.keyDown(key, { key: "Escape", isComposing: true });
  fireEvent.keyDown(key, { key: "Escape", repeat: true });
  expect(close).not.toHaveBeenCalled();
  const prompt = render(<div role="dialog" data-pending-requests=""><button>Return</button></div>);
  fireEvent.keyDown(screen.getByText("Return"), { key: "Escape" });
  expect(close).not.toHaveBeenCalled();
  prompt.unmount();
  fireEvent.keyDown(key, { key: "Escape" });
  expect(close).toHaveBeenCalledOnce();
});

it("隐藏的常驻菜单不拦截辅助抽屉取消键，遮罩关闭后的第二击不会落入主区", () => {
  setViewportWidth(760);
  const close = vi.fn(), send = vi.fn();
  renderShell({
    dock: <button type="button">Auxiliary</button>, dockOpen: true, onCloseRequestDrawer: close,
    main: () => <><div role="menu" hidden /><button onClick={send}>Send</button></>,
    overlay: <div data-pending-overlay="" data-testid="overlay" />,
  });
  fireEvent.keyDown(screen.getByText("Auxiliary"), { key: "Escape" });
  expect(close).toHaveBeenCalledOnce();
  for (const id of ["overlay", "review-drawer-shade"]) {
    fireEvent.click(screen.getByTestId(id), { detail: 1 });
    fireEvent.click(screen.getByText("Send"), { detail: 2 });
    expect(send).not.toHaveBeenCalled();
  }
  fireEvent.click(screen.getByText("Send"), { detail: 1 });
  expect(send).toHaveBeenCalledOnce();
});

it("清理记录时拦截切页，连击不能从遮罩打到背后的按钮，单击仍可用", () => {
  const change = vi.fn();
  const button = vi.fn();
  const { unmount } = renderShell({
    onNewSession: change, onOpenWorkspace: change, onOpenSearch: change,
    main: () => <button onClick={button}>Settings</button>,
    overlay: <><div data-hook-clear="" data-testid="shade" />
      <div role="dialog" data-hook-clear=""><button type="button">Cancel</button></div></>,
  });
  for (const key of ["k", "n", "o"]) {
    expect(fireEvent.keyDown(screen.getByText("Cancel"), { key, ctrlKey: true })).toBe(false);
  }
  expect(change).not.toHaveBeenCalled();
  for (const target of [screen.getByTestId("shade"), screen.getByText("Cancel")]) {
    fireEvent.click(target, { detail: 1 });
    fireEvent.click(screen.getByText("Settings"), { detail: 2 });
    expect(button).not.toHaveBeenCalled();
  }
  fireEvent.click(screen.getByText("Settings"), { detail: 1 });
  expect(button).toHaveBeenCalledOnce();
  unmount();
});

it("导入工作区指令时不切走页面，遮罩消失后的双击不能落到背后", () => {
  const change = vi.fn(), underlying = vi.fn();
  renderShell({
    onNewSession: change, onOpenWorkspace: change, onOpenSearch: change,
    main: () => <button onClick={underlying}>Behind</button>,
    overlay: <><div data-instruction-dialog="" data-testid="shade" />
      <div role="dialog" data-instruction-dialog=""><button type="button">Review</button></div></>,
  });
  for (const key of ["k", "n", "o"])
    expect(fireEvent.keyDown(screen.getByText("Review"), { key, ctrlKey: true })).toBe(false);
  expect(change).not.toHaveBeenCalled();
  fireEvent.click(screen.getByTestId("shade"), { detail: 1 });
  fireEvent.click(screen.getByText("Behind"), { detail: 2 });
  expect(underlying).not.toHaveBeenCalled();
  fireEvent.click(screen.getByText("Behind"), { detail: 1 });
  expect(underlying).toHaveBeenCalledOnce();
});

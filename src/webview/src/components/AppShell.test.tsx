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

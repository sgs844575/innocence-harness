// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MessageForkMenu } from "./MessageForkMenu";

const t = (key: string) => key;

function viewport(width: number, height: number): void {
  vi.spyOn(document.documentElement, "clientWidth", "get").mockReturnValue(width);
  vi.spyOn(document.documentElement, "clientHeight", "get").mockReturnValue(height);
}

function renderMenu(overrides: Partial<Parameters<typeof MessageForkMenu>[0]> = {}) {
  const props = { t, onFork: vi.fn(), ...overrides };
  const view = render(<MessageForkMenu {...props} />);
  return { ...view, ...props };
}

beforeEach(() => {
  viewport(800, 600);
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("MessageForkMenu", () => {
  it("renders only the trigger while closed and exposes its menu relationship", () => {
    renderMenu();
    const trigger = screen.getByRole("button", { name: "chat.fork.menu" });
    expect(trigger).toHaveAttribute("aria-haspopup", "menu");
    expect(trigger).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByRole("menu", { name: "chat.fork.menu" })).toBeNull();
  });

  it("opens a token-styled menu with the signed copy and focuses its action", () => {
    renderMenu();
    fireEvent.click(screen.getByRole("button", { name: "chat.fork.menu" }));
    const trigger = screen.getByRole("button", { name: "chat.fork.menu" });
    const menu = screen.getByRole("menu", { name: "chat.fork.menu" });
    expect(trigger).toHaveAttribute("aria-expanded", "true");
    expect(trigger.getAttribute("aria-controls")).toBe(menu.id);
    expect(menu.className).toContain("fixed");
    expect(menu.className).toContain("w-[296px]");
    expect(menu.className).toContain("max-w-[calc(100vw-24px)]");
    expect(menu.className).toContain("rounded-(--radius-pop)");
    expect(menu.className).toContain("border-(--color-border)");
    expect(menu.className).toContain("bg-(--color-popup)");
    expect(menu.className).toContain("shadow-(--shadow-pop)");
    expect(menu.className).toContain("dropdown-in");
    expect(screen.getByText("chat.fork.action")).toBeTruthy();
    expect(screen.getByText("chat.fork.actionDesc")).toBeTruthy();
    expect(screen.getByText("chat.fork.shared")).toBeTruthy();
    expect(document.activeElement).toBe(screen.getByRole("menuitem"));
  });

  it("uses explicit length utilities for the signed title and metadata sizes", () => {
    renderMenu();
    fireEvent.click(screen.getByRole("button", { name: "chat.fork.menu" }));
    expect(screen.getByText("chat.fork.action")).toHaveClass("text-(length:--font-size-body)");
    expect(screen.getByText("chat.fork.actionDesc")).toHaveClass("text-(length:--font-size-meta)");
    expect(screen.getByText("chat.fork.shared").closest("div")).toHaveClass("text-(length:--font-size-meta)");
  });

  it("caps the menu height to the viewport minus both EDGE gutters", () => {
    renderMenu();
    fireEvent.click(screen.getByRole("button", { name: "chat.fork.menu" }));
    expect(screen.getByRole("menu").style.maxHeight).toBe("calc(100dvh - 24px)");
  });

  it("repositions a short disabled menu when ready content grows near the bottom without a resize", () => {
    let menuHeight = 64;
    vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockImplementation(function (this: HTMLElement) {
      return this.getAttribute("role") === "menu" ? menuHeight : 0;
    });
    const { rerender, onFork } = renderMenu({ forkPending: true });
    const trigger = screen.getByRole("button", { name: "chat.fork.menu" });
    Object.defineProperty(trigger, "getBoundingClientRect", {
      configurable: true,
      value: () => ({ left: 500, top: 500, right: 528, bottom: 528, width: 28, height: 28, x: 500, y: 500, toJSON: () => ({}) }),
    });
    fireEvent.click(trigger);
    const menu = screen.getByRole("menu");
    expect(menu).toHaveAttribute("data-placement", "top");
    expect(menu.style.top).toBe("432px");

    menuHeight = 180;
    rerender(<MessageForkMenu t={t} onFork={onFork} forkPending={false} />);
    expect(screen.getByRole("menu")).toBe(menu);
    expect(menu.style.top).toBe("316px");
    expect(document.activeElement).toBe(screen.getByRole("menuitem"));
  });

  it("forks only when its ready action is activated and closes after one call", () => {
    const { onFork } = renderMenu();
    fireEvent.click(screen.getByRole("button", { name: "chat.fork.menu" }));
    fireEvent.click(screen.getByRole("menuitem"));
    expect(onFork).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("menu")).toBeNull();
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "chat.fork.menu" }));
  });

  it.each([
    { forkPending: true, title: "chat.fork.loading", description: "chat.fork.loadingSlow" },
    { forkRunning: true, title: "chat.fork.action", description: "chat.fork.running" },
    { forkPending: true, forkRunning: true, title: "chat.fork.loading", description: "chat.fork.loadingSlow" },
  ])("keeps a busy action inert with its reason ($forkPending, $forkRunning)", ({ forkPending, forkRunning, title, description }) => {
    const { onFork } = renderMenu({ forkPending, forkRunning });
    fireEvent.click(screen.getByRole("button", { name: "chat.fork.menu" }));
    const item = screen.getByRole("menuitem");
    expect(item).toHaveAttribute("aria-disabled", "true");
    expect(item).toHaveAttribute("aria-description", description);
    expect(screen.getByText(title)).toBeTruthy();
    expect(screen.getByText(description)).toBeTruthy();
    expect(screen.queryByText("chat.fork.shared")).toBeNull();
    fireEvent.click(item);
    fireEvent.keyDown(item, { key: "Enter" });
    fireEvent.keyDown(item, { key: " " });
    expect(onFork).not.toHaveBeenCalled();
  });

  it("updates an open menu in place when a pending fork becomes ready", () => {
    const { rerender, onFork } = renderMenu({ forkPending: true });
    fireEvent.click(screen.getByRole("button", { name: "chat.fork.menu" }));
    const menu = screen.getByRole("menu");
    expect(screen.getByRole("menuitem")).toHaveAttribute("aria-disabled", "true");
    rerender(<MessageForkMenu t={t} onFork={onFork} forkPending={false} />);
    expect(screen.getByRole("menu")).toBe(menu);
    expect(screen.getByRole("menuitem")).not.toHaveAttribute("aria-disabled");
    expect(screen.getByText("chat.fork.shared")).toBeTruthy();
    fireEvent.click(screen.getByRole("menuitem"));
    expect(onFork).toHaveBeenCalledTimes(1);
  });

  it("moves focus with arrow keys, Home, and End, and Escape returns it to the exact opener", () => {
    renderMenu();
    const trigger = screen.getByRole("button", { name: "chat.fork.menu" });
    trigger.focus();
    fireEvent.keyDown(trigger, { key: "Enter" });
    const item = screen.getByRole("menuitem");
    expect(document.activeElement).toBe(item);
    fireEvent.keyDown(item, { key: "ArrowDown" });
    expect(document.activeElement).toBe(item);
    fireEvent.keyDown(item, { key: "ArrowUp" });
    expect(document.activeElement).toBe(item);
    fireEvent.keyDown(item, { key: "Home" });
    expect(document.activeElement).toBe(item);
    fireEvent.keyDown(item, { key: "End" });
    expect(document.activeElement).toBe(item);
    const focus = vi.spyOn(trigger, "focus");
    fireEvent.keyDown(item, { key: "Escape" });
    expect(screen.queryByRole("menu")).toBeNull();
    expect(focus).toHaveBeenCalledWith({ preventScroll: true });
    expect(document.activeElement).toBe(trigger);
  });

  it("closes on Tab and returns focus to the opener", () => {
    renderMenu();
    const trigger = screen.getByRole("button", { name: "chat.fork.menu" });
    trigger.focus();
    fireEvent.keyDown(trigger, { key: "Enter" });
    fireEvent.keyDown(screen.getByRole("menuitem"), { key: "Tab" });
    expect(screen.queryByRole("menu")).toBeNull();
    expect(document.activeElement).toBe(trigger);
  });

  it("does not restore focus again after the user has moved elsewhere", () => {
    vi.useFakeTimers();
    try {
      render(
        <>
          <MessageForkMenu t={t} onFork={vi.fn()} />
          <button type="button">other control</button>
        </>,
      );
      fireEvent.click(screen.getByRole("button", { name: "chat.fork.menu" }));
      fireEvent.click(screen.getByRole("menuitem"));
      const other = screen.getByRole("button", { name: "other control" });
      other.focus();
      vi.runAllTimers();
      expect(document.activeElement).toBe(other);
    } finally {
      vi.useRealTimers();
    }
  });

  it("closes on an outside press without stealing focus from the pressed control", () => {
    render(
      <>
        <MessageForkMenu t={t} onFork={vi.fn()} />
        <button type="button">other control</button>
      </>,
    );
    fireEvent.click(screen.getByRole("button", { name: "chat.fork.menu" }));
    const other = screen.getByRole("button", { name: "other control" });
    other.focus();
    const focus = vi.spyOn(screen.getByRole("button", { name: "chat.fork.menu" }), "focus");
    fireEvent.pointerDown(other);
    expect(screen.queryByRole("menu")).toBeNull();
    expect(document.activeElement).toBe(other);
    expect(focus).not.toHaveBeenCalled();
  });

  it("closes on outside scroll but preserves internal menu scrolling", () => {
    renderMenu();
    const trigger = screen.getByRole("button", { name: "chat.fork.menu" });
    fireEvent.click(trigger);
    const menu = screen.getByRole("menu");
    fireEvent.scroll(menu);
    expect(screen.getByRole("menu")).toBe(menu);
    fireEvent.scroll(trigger);
    expect(screen.queryByRole("menu")).toBeNull();
  });

  it.each([
    {
      name: "right-aligns below when there is room",
      viewport: { width: 800, height: 600 },
      trigger: { left: 500, top: 200, width: 28, height: 28 },
      placement: "bottom",
      left: "232px",
      top: "232px",
    },
    {
      name: "opens above when the bottom edge would overflow",
      viewport: { width: 800, height: 600 },
      trigger: { left: 500, top: 500, width: 28, height: 28 },
      placement: "top",
      left: "232px",
      top: "384px",
    },
    {
      name: "clamps inside a narrow viewport when neither side fits",
      viewport: { width: 320, height: 300 },
      trigger: { left: 260, top: 100, width: 28, height: 28 },
      placement: "bottom",
      left: "12px",
      top: "132px",
    },
  ])("$name", ({ viewport: size, trigger, placement, left, top }) => {
    viewport(size.width, size.height);
    renderMenu();
    const opener = screen.getByRole("button", { name: "chat.fork.menu" });
    Object.defineProperty(opener, "getBoundingClientRect", {
      configurable: true,
      value: () => ({ ...trigger, right: trigger.left + trigger.width, bottom: trigger.top + trigger.height, x: trigger.left, y: trigger.top, toJSON: () => ({}) }),
    });
    fireEvent.click(opener);
    const menu = screen.getByRole("menu");
    Object.defineProperty(menu, "offsetWidth", { configurable: true, get: () => 296 });
    Object.defineProperty(menu, "offsetHeight", { configurable: true, get: () => 112 });
    fireEvent(window, new Event("resize"));
    expect(menu).toHaveAttribute("data-placement", placement);
    expect(menu.style.left).toBe(left);
    expect(menu.style.top).toBe(top);
  });

  it("removes its dismissal and resize listeners on unmount", () => {
    const removeDocument = vi.spyOn(document, "removeEventListener");
    const removeWindow = vi.spyOn(window, "removeEventListener");
    const view = renderMenu();
    fireEvent.click(screen.getByRole("button", { name: "chat.fork.menu" }));
    view.unmount();
    for (const name of ["pointerdown", "keydown", "scroll"]) {
      expect(removeDocument).toHaveBeenCalledWith(name, expect.any(Function), true);
    }
    expect(removeWindow).toHaveBeenCalledWith("resize", expect.any(Function));
  });
});

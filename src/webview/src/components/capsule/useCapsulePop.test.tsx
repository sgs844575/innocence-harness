// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useCapsulePop } from "./useCapsulePop";

let triggerRect = { left: 300, top: 200, width: 40, height: 32 };

function Harness(): React.JSX.Element {
  const pop = useCapsulePop();
  const triggerRef = (kind: "todo" | "activity") => (element: HTMLButtonElement | null): void => {
    pop.setTriggerRef(kind, element);
    if (!element) return;
    Object.defineProperty(element, "getBoundingClientRect", {
      configurable: true,
      value: () => ({ ...triggerRect, x: triggerRect.left, y: triggerRect.top, right: triggerRect.left + triggerRect.width, bottom: triggerRect.top + triggerRect.height, toJSON: () => ({}) }),
    });
  };
  return (
    <>
      <button ref={triggerRef("todo")} onClick={() => pop.toggle("todo")}>todo</button>
      <button ref={triggerRef("activity")} onClick={() => pop.toggle("activity")}>activity</button>
      <div
        ref={(element) => {
          pop.setPopRef("todo", element);
          if (!element) return;
          Object.defineProperty(element, "offsetWidth", { configurable: true, get: () => 320 });
          Object.defineProperty(element, "offsetHeight", { configurable: true, get: () => 100 });
        }}
        hidden={pop.openKind !== "todo"}
        data-testid="pop-todo"
        style={{ left: pop.position.left, top: pop.position.top }}
      >
        todo pop
      </div>
      <div ref={(element) => pop.setPopRef("activity", element)} hidden={pop.openKind !== "activity"} data-testid="pop-activity">activity pop</div>
    </>
  );
}

beforeEach(() => {
  triggerRect = { left: 300, top: 200, width: 40, height: 32 };
  vi.spyOn(document.documentElement, "clientWidth", "get").mockReturnValue(800);
  vi.spyOn(document.documentElement, "clientHeight", "get").mockReturnValue(600);
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("useCapsulePop", () => {
  it("positions the fixed popover above and centered on its trigger", () => {
    render(<Harness />);
    fireEvent.click(screen.getByRole("button", { name: "todo" }));
    const pop = screen.getByTestId("pop-todo");
    expect(pop.hidden).toBe(false);
    expect(pop.style.left).toBe("160px");
    expect(pop.style.top).toBe("96px");
  });

  it("keeps only one popover open at a time", () => {
    render(<Harness />);
    fireEvent.click(screen.getByRole("button", { name: "todo" }));
    fireEvent.click(screen.getByRole("button", { name: "activity" }));
    expect(screen.getByTestId("pop-todo").hidden).toBe(true);
    expect(screen.getByTestId("pop-activity").hidden).toBe(false);
  });

  it("closes on Escape and returns focus to the trigger", () => {
    render(<Harness />);
    const trigger = screen.getByRole("button", { name: "todo" });
    fireEvent.click(trigger);
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.getByTestId("pop-todo").hidden).toBe(true);
    expect(document.activeElement).toBe(trigger);
  });

  it("closes on an outside pointer press but not on an inside press", () => {
    render(<Harness />);
    fireEvent.click(screen.getByRole("button", { name: "todo" }));
    fireEvent.pointerDown(screen.getByTestId("pop-todo"));
    expect(screen.getByTestId("pop-todo").hidden).toBe(false);
    fireEvent.pointerDown(document.body);
    expect(screen.getByTestId("pop-todo").hidden).toBe(true);
  });

  it("closes on outside scroll, preserves internal scrolling, and repositions on resize", () => {
    render(<Harness />);
    fireEvent.click(screen.getByRole("button", { name: "todo" }));
    fireEvent.scroll(screen.getByTestId("pop-todo"));
    expect(screen.getByTestId("pop-todo").hidden).toBe(false);
    fireEvent.scroll(document);
    expect(screen.getByTestId("pop-todo").hidden).toBe(true);

    fireEvent.click(screen.getByRole("button", { name: "todo" }));
    triggerRect = { ...triggerRect, left: 0 };
    fireEvent(window, new Event("resize"));
    expect(screen.getByTestId("pop-todo").style.left).toBe("12px");
  });

  it("removes resize and document listeners on unmount", () => {
    const removeWindow = vi.spyOn(window, "removeEventListener");
    const removeDocument = vi.spyOn(document, "removeEventListener");
    const view = render(<Harness />);
    fireEvent.click(screen.getByRole("button", { name: "todo" }));
    view.unmount();
    expect(removeWindow).toHaveBeenCalledWith("resize", expect.any(Function));
    expect(removeDocument).toHaveBeenCalledWith("pointerdown", expect.any(Function), true);
    expect(removeDocument).toHaveBeenCalledWith("keydown", expect.any(Function), true);
    expect(removeDocument).toHaveBeenCalledWith("scroll", expect.any(Function), true);
  });
});

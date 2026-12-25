// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { OverflowFade } from "./OverflowFade";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function setWidths(element: HTMLElement, scrollWidth: number, clientWidth: number): void {
  Object.defineProperty(element, "scrollWidth", { configurable: true, value: scrollWidth });
  Object.defineProperty(element, "clientWidth", { configurable: true, value: clientWidth });
}

describe("OverflowFade", () => {
  it("keeps the full title available without using an ellipsis", () => {
    render(<OverflowFade text="一个很长的会话标题" />);
    const text = screen.getByTestId("overflow-fade-text");
    expect(screen.getByTitle("一个很长的会话标题")).toBeTruthy();
    expect(text.textContent).toBe("一个很长的会话标题");
    expect(text.className).not.toContain("truncate");
  });

  it("adds a pointer-events-none overlay only when the text overflows", () => {
    const { container } = render(<OverflowFade text="超长标题" />);
    const text = screen.getByTestId("overflow-fade-text");
    setWidths(text, 300, 100);
    fireEvent(window, new Event("resize"));
    const edge = screen.getByTestId("overflow-fade-edge");
    expect(edge.className).toContain("pointer-events-none");
    expect(edge.getAttribute("aria-hidden")).toBe("true");
    expect(container.innerHTML).not.toContain("mask-image");

    setWidths(text, 100, 100);
    fireEvent(window, new Event("resize"));
    expect(screen.queryByTestId("overflow-fade-edge")).toBeNull();
  });

  it("accepts a semantic fade token and disconnects its observer on unmount", () => {
    const disconnect = vi.fn();
    class Observer {
      observe = vi.fn();
      disconnect = disconnect;
      unobserve = vi.fn();
    }
    vi.stubGlobal("ResizeObserver", Observer);
    const view = render(<OverflowFade text="标题" fadeColor="var(--color-sidebar)" />);
    const text = screen.getByTestId("overflow-fade-text");
    setWidths(text, 200, 100);
    fireEvent(window, new Event("resize"));
    expect(screen.getByTestId("overflow-fade-edge").style.getPropertyValue("--overflow-fade-color")).toBe(
      "var(--color-sidebar)",
    );
    view.unmount();
    expect(disconnect).toHaveBeenCalledTimes(1);
  });
});

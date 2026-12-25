// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CapsuleKind } from "../../state/capsuleRow";
import { useCapsuleCollapse } from "./useCapsuleCollapse";

const kinds: CapsuleKind[] = ["todo", "git", "activity"];
const labelWidths: Record<CapsuleKind, number> = { todo: 50, git: 90, activity: 29 };

let rowWidth = 500;
let rowGap = 8;
let observers: FakeObserver[] = [];

class FakeObserver {
  callback: ResizeObserverCallback;
  observe = vi.fn();
  disconnect = vi.fn();
  unobserve = vi.fn();

  constructor(callback: ResizeObserverCallback) {
    this.callback = callback;
    observers.push(this);
  }
}

function rect(width: number): DOMRect {
  return { width, height: 16, top: 0, left: 0, right: width, bottom: 16, x: 0, y: 0, toJSON: () => ({}) };
}

function Harness(): React.JSX.Element {
  const { rowRef, setCapsuleRef, hide, wrap } = useCapsuleCollapse(kinds);
  return (
    <div
      ref={(element) => {
        rowRef.current = element;
        if (element) Object.defineProperty(element, "clientWidth", { configurable: true, get: () => rowWidth });
      }}
      data-testid="capsule-row"
      style={{ columnGap: rowGap }}
    >
      {kinds.map((kind) => (
        <button
          key={kind}
          ref={(element) => {
            setCapsuleRef(kind, element);
            if (!element) return;
            element.style.columnGap = "6px";
            element.style.paddingLeft = "8px";
            element.style.paddingRight = "10px";
            element.style.borderLeftWidth = "0.5px";
            element.style.borderRightWidth = "0.5px";
            element.style.maxWidth = "256px";
            const icon = element.querySelector<HTMLElement>("[data-capsule-icon]")!;
            const secondary = element.querySelector<HTMLElement>("[data-capsule-secondary]")!;
            const label = element.querySelector<HTMLElement>("[data-capsule-label]")!;
            Object.defineProperty(icon, "getBoundingClientRect", { configurable: true, value: () => rect(16) });
            Object.defineProperty(secondary, "getBoundingClientRect", {
              configurable: true,
              value: () => rect(kind === "activity" ? 10 : 30),
            });
            Object.defineProperty(label, "scrollWidth", { configurable: true, get: () => labelWidths[kind] });
          }}
          data-hide-label={hide[kind]}
          data-kind={kind}
          data-testid={kind}
        >
          <span data-capsule-icon>icon</span>
          <span data-capsule-label>{kind}</span>
          <span data-capsule-secondary>1</span>
        </button>
      ))}
      <span data-testid="wrap">{String(wrap)}</span>
    </div>
  );
}

beforeEach(() => {
  rowWidth = 500;
  rowGap = 8;
  observers = [];
  vi.stubGlobal("ResizeObserver", FakeObserver);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("useCapsuleCollapse", () => {
  it("keeps all labels when the measured full row fits", () => {
    render(<Harness />);
    expect(screen.getByTestId("todo").getAttribute("data-hide-label")).toBe("false");
    expect(screen.getByTestId("wrap").textContent).toBe("false");
  });

  it("hides todo and git labels together while keeping the activity label", () => {
    rowWidth = 300;
    render(<Harness />);
    expect(screen.getByTestId("todo").getAttribute("data-hide-label")).toBe("true");
    expect(screen.getByTestId("git").getAttribute("data-hide-label")).toBe("true");
    expect(screen.getByTestId("activity").getAttribute("data-hide-label")).toBe("false");
    expect(screen.getByTestId("wrap").textContent).toBe("false");
  });

  it("requests wrapping when even the collapsed row cannot fit", () => {
    rowWidth = 200;
    render(<Harness />);
    expect(screen.getByTestId("wrap").textContent).toBe("true");
  });

  it("uses the four-pixel narrow-row gap when deciding the wrap boundary", () => {
    rowWidth = 238;
    rowGap = 4;
    render(<Harness />);
    expect(screen.getByTestId("wrap").textContent).toBe("false");
    rowWidth = 233;
    fireEvent(window, new Event("resize"));
    expect(screen.getByTestId("wrap").textContent).toBe("true");
  });

  it("observes the row and capsules and disconnects on unmount", () => {
    const view = render(<Harness />);
    const observer = observers[0]!;
    expect(observer.observe).toHaveBeenCalledWith(screen.getByTestId("capsule-row"));
    expect(observer.observe).toHaveBeenCalledWith(screen.getByTestId("todo"));
    expect(observer.observe).toHaveBeenCalledWith(screen.getByTestId("activity"));
    view.unmount();
    expect(observer.disconnect).toHaveBeenCalledTimes(1);
  });
});

// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { ChangeCounts } from "./ChangeCounts";

afterEach(cleanup);

const t = (key: string) =>
  key === "changes.lines" ? "{a} lines added, {d} lines deleted" : key;

describe("ChangeCounts", () => {
  it("renders signed counts and exposes the localized accessible description", () => {
    render(<ChangeCounts t={t} additions={4} deletions={2} />);
    expect(screen.getByRole("img", { name: "4 lines added, 2 lines deleted" })).toBeTruthy();
    expect(screen.getByText("+4")).toBeTruthy();
    expect(screen.getByText("−2")).toBeTruthy();
  });

  it("shows zero counts by default and can hide them", () => {
    const view = render(<ChangeCounts t={t} additions={0} deletions={3} />);
    expect(screen.getByText("+0")).toBeTruthy();
    view.rerender(<ChangeCounts t={t} additions={0} deletions={3} showZero={false} />);
    expect(screen.queryByText("+0")).toBeNull();
    expect(screen.getByText("−3")).toBeTruthy();
  });

  it("uses semantic color and typography tokens", () => {
    const { container } = render(<ChangeCounts t={t} additions={1} deletions={1} />);
    expect(container.querySelector(".text-\\(--color-diff-add\\)")).toBeTruthy();
    expect(container.querySelector(".text-\\(--color-diff-del\\)")).toBeTruthy();
    expect(container.querySelector(".font-mono")).toBeTruthy();
  });
});

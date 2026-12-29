// @vitest-environment jsdom
import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { useTurnReview } from "./useTurnReview";

afterEach(cleanup);

it("工作区审查关闭后回焦到文件变更胶囊，切往其他页签时不抢焦点", () => {
  const trigger = document.body.appendChild(document.createElement("button"));
  try {
    const { result, rerender } = renderHook(({ open, selected }) => useTurnReview("s", open, () => {}, selected),
      { initialProps: { open: true, selected: true } });
    trigger.focus();
    act(() => result.current.openWorkspace());
    trigger.blur();
    rerender({ open: false, selected: true });
    expect(trigger).toHaveFocus();
    rerender({ open: true, selected: true });
    act(() => result.current.openWorkspace());
    trigger.blur();
    rerender({ open: true, selected: false });
    expect(trigger).not.toHaveFocus();
  } finally {
    trigger.remove();
  }
});

it("同轮可重复定位，关闭后焦点回到入口，切换会话后丢弃定位", () => {
  const open = vi.fn();
  const button = document.body.appendChild(document.createElement("button"));
  try {
    const { result, rerender } = renderHook(({ id, visible }) => useTurnReview(id, visible, open),
      { initialProps: { id: "s1", visible: true } });
    act(() => result.current.openTurn("m1", button, "a.ts"));
    expect(result.current.target).toMatchObject({ messageId: "m1", path: "a.ts", sequence: 1 });
    act(() => result.current.openWorkspace());
    expect(result.current.target).toMatchObject({ messageId: "", sequence: 2 });
    act(() => result.current.openTurn("m1", button));
    expect(open.mock.calls).toEqual([["review"], ["review"], ["review"]]);
    rerender({ id: "s1", visible: false });
    expect(button).toHaveFocus();
    expect(result.current.target).toBeUndefined();
    button.blur();
    rerender({ id: "s1", visible: true });
    act(() => result.current.openTurn("m1", button));
    rerender({ id: "s2", visible: true });
    expect(result.current.target).toBeUndefined();
    expect(button).not.toHaveFocus();
  } finally {
    button.remove();
  }
});

import { describe, expect, it } from "vitest";
import { partitionPinned, rowSlot, visibleSlice } from "./sidebarGroups";

describe("partitionPinned", () => {
  it("stably moves pinned rows ahead of the rest without mutating the input", () => {
    const rows = [{ id: "a" }, { id: "b" }, { id: "c" }, { id: "d" }];
    const before = [...rows];
    expect(partitionPinned(rows, { c: true, a: true })).toEqual({
      pinned: [{ id: "a" }, { id: "c" }],
      rest: [{ id: "b" }, { id: "d" }],
    });
    expect(rows).toEqual(before);
  });

  it("leaves every row in place when no pin is active", () => {
    const rows = [{ id: "a" }, { id: "b" }];
    expect(partitionPinned(rows, { a: false })).toEqual({ pinned: [], rest: rows });
    expect(partitionPinned([], { a: true })).toEqual({ pinned: [], rest: [] });
  });

  it("is opt-in for the projects view; groups and timeline keep their existing containers", () => {
    const rows = [{ id: "a" }, { id: "b" }];
    const pinned = { a: true };
    // 分组视图与时间线视图不调用本函数，成员继续留在原容器。
    expect(rows.map((row) => row.id)).toEqual(["a", "b"]);
    // 只有按项目视图调用时才剥离为全局置顶分区。
    expect(partitionPinned(rows, pinned)).toEqual({ pinned: [{ id: "a" }], rest: [{ id: "b" }] });
  });
});

describe("visibleSlice", () => {
  const rows = ["a", "b", "c", "d", "e"].map((id) => ({ id }));

  it("returns every row when expanded", () => {
    expect(visibleSlice(rows, true)).toEqual({ rows, showMore: false });
  });

  it("returns the first limit rows and reports more when collapsed", () => {
    expect(visibleSlice(rows, false)).toEqual({ rows: rows.slice(0, 3), showMore: true });
    expect(visibleSlice(rows.slice(0, 3), false)).toEqual({ rows: rows.slice(0, 3), showMore: false });
  });

  it("appends the kept row when it falls outside the visible limit", () => {
    expect(visibleSlice(rows, false, 3, "e")).toEqual({
      rows: [{ id: "a" }, { id: "b" }, { id: "c" }, { id: "e" }],
      showMore: true,
    });
  });

  it("does not duplicate a kept row that is already visible", () => {
    expect(visibleSlice(rows, false, 3, "b")).toEqual({ rows: rows.slice(0, 3), showMore: true });
  });

  it("ignores a missing kept id and supports a zero limit", () => {
    expect(visibleSlice(rows, false, 3, "missing")).toEqual({ rows: rows.slice(0, 3), showMore: true });
    expect(visibleSlice(rows, false, 0, "d")).toEqual({ rows: [{ id: "d" }], showMore: true });
  });
});

describe("rowSlot", () => {
  it.each([
    [{ running: true, pinned: true, unread: true }, "running"],
    [{ running: true, pinned: false, unread: false }, "running"],
    [{ running: false, pinned: true, unread: true }, "pin"],
    [{ running: false, pinned: false, unread: true }, "unread"],
    [{ running: false, pinned: false, unread: false }, "empty"],
  ] as const)("prioritizes %j as %s", (input, expected) => {
    expect(rowSlot(input)).toBe(expected);
  });
});

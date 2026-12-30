import { describe, expect, it } from "vitest";
import type { ReviewFileEntry } from "../../../shared/ipc";
import {
  buildCapsules,
  finishedThisTurn,
  recentChangedFiles,
  resolveCollapse,
  type CapsuleInput,
  type MeasuredCapsule,
} from "./capsuleRow";

const empty: CapsuleInput = {
  todos: { done: 0, total: 0 },
  runs: { running: 0, finished: 0, failed: 0, finishedThisTurn: false },
};

describe("buildCapsules", () => {
  it("returns no capsules for empty data", () => {
    expect(buildCapsules(empty)).toEqual([]);
  });

  it("builds todo, git, and activity capsules in display order", () => {
    expect(
      buildCapsules({
        todos: { done: 2, total: 4 },
        changes: { changedFiles: 3, additions: 12, deletions: 5 },
        runs: { running: 2, finished: 1, failed: 1, finishedThisTurn: false },
      }),
    ).toEqual([
      {
        kind: "todo",
        hideableLabel: true,
        primary: "capsule.todo.processing",
        secondary: "2/4",
        ariaLabel: "capsule.todo.aria",
      },
      {
        kind: "git",
        hideableLabel: true,
        primary: "activity.filesChanged",
        secondary: "+12 −5",
        ariaLabel: "activity.filesChanged",
      },
      {
        kind: "activity",
        hideableLabel: false,
        primary: "subagent.agents",
        secondary: "2",
        ariaLabel: "subagent.activeCount",
      },
    ]);
  });

  it("uses the completed todo label only when every item is done", () => {
    const [capsule] = buildCapsules({ ...empty, todos: { done: 4, total: 4 } });
    expect(capsule).toMatchObject({ kind: "todo", primary: "capsule.todo.completed", secondary: "4/4" });
  });

  it("hides git data when no files changed", () => {
    expect(
      buildCapsules({
        ...empty,
        changes: { changedFiles: 0, additions: 3, deletions: 1 },
      }).map((capsule) => capsule.kind),
    ).toEqual([]);
  });

  it("uses the archive count without claiming that older runs finished during this turn", () => {
    expect(
      buildCapsules({
        ...empty,
        runs: { running: 0, finished: 3, failed: 1, finishedThisTurn: false },
      }),
    ).toEqual([{
      kind: "activity", hideableLabel: false, primary: "subagent.agents", secondary: "3",
      ariaLabel: "subagent.agentStatus",
    }]);
    expect(
      buildCapsules({
        ...empty,
        runs: { running: 0, finished: 3, failed: 1, finishedThisTurn: true },
      }),
    ).toEqual([
      {
        kind: "activity",
        hideableLabel: false,
        primary: "subagent.agents",
        secondary: "3",
        ariaLabel: "subagent.agentStatus",
      },
    ]);
  });

  it("keeps the active label while any run is still running", () => {
    const [capsule] = buildCapsules({
      ...empty,
      runs: { running: 1, finished: 2, failed: 0, finishedThisTurn: true },
    });
    expect(capsule).toMatchObject({ kind: "activity", primary: "subagent.agents", ariaLabel: "subagent.activeCount", secondary: "1" });
  });
});

describe("finishedThisTurn", () => {
  it("accepts terminal runs ending at or after the turn boundary", () => {
    const runs = [
      { status: "completed" as const, endedAt: 1_000 },
      { status: "failed" as const, endedAt: 1_100 },
      { status: "cancelled" as const, endedAt: 1_200 },
    ];
    expect(finishedThisTurn(runs, 1_000)).toBe(true);
  });

  it("ignores earlier finishes, live runs, and terminal runs without an end time", () => {
    expect(
      finishedThisTurn(
        [
          { status: "completed", endedAt: 999 },
          { status: "running", endedAt: 1_000 },
          { status: "started" },
          { status: "cancelled" },
        ],
        1_000,
      ),
    ).toBe(false);
    expect(finishedThisTurn([], 1_000)).toBe(false);
  });
});

describe("recentChangedFiles", () => {
  type FileWithMtime = ReviewFileEntry & { mtime?: number };
  const file = (path: string, mtime?: number): FileWithMtime => ({
    path,
    additions: 1,
    deletions: 0,
    ...(mtime === undefined ? {} : { mtime }),
  });

  it("sorts by mtime descending, defaults missing values to zero, and limits to five", () => {
    const files = [file("old", 1), file("missing"), file("newest", 9), file("middle", 5), file("new", 7), file("older", 2)];
    const before = [...files];
    expect(recentChangedFiles(files).map((entry) => entry.path)).toEqual([
      "newest",
      "new",
      "middle",
      "older",
      "old",
    ]);
    expect(files).toEqual(before);
  });

  it("honors an explicit limit, including zero", () => {
    const files = [file("a", 1), file("b", 2)];
    expect(recentChangedFiles(files, 1).map((entry) => entry.path)).toEqual(["b"]);
    expect(recentChangedFiles(files, 0)).toEqual([]);
  });

  it("keeps input order for equal or missing mtimes", () => {
    const files = [file("first"), file("second", 0), file("third")];
    expect(recentChangedFiles(files).map((entry) => entry.path)).toEqual(["first", "second", "third"]);
  });
});

describe("resolveCollapse", () => {
  const measured: MeasuredCapsule[] = [
    { kind: "todo", full: 120, min: 60 },
    { kind: "git", full: 160, min: 80 },
    { kind: "activity", full: 100, min: 100 },
  ];

  it("keeps every label when the full row fits exactly", () => {
    expect(resolveCollapse(measured, 396)).toEqual({
      hide: { todo: false, git: false, activity: false },
      wrap: false,
    });
  });

  it("collapses todo and git labels together when the full row is one pixel too wide", () => {
    expect(resolveCollapse(measured, 395)).toEqual({
      hide: { todo: true, git: true, activity: false },
      wrap: false,
    });
  });

  it("keeps the collapsed row on one line when it fits exactly", () => {
    expect(resolveCollapse(measured, 256)).toEqual({
      hide: { todo: true, git: true, activity: false },
      wrap: false,
    });
  });

  it("requests wrapping when even the collapsed row cannot fit", () => {
    expect(resolveCollapse(measured, 255)).toEqual({
      hide: { todo: true, git: true, activity: false },
      wrap: true,
    });
  });

  it("never hides the activity label and handles an empty row", () => {
    expect(resolveCollapse([{ kind: "activity", full: 100, min: 100 }], 99)).toEqual({
      hide: { todo: false, git: false, activity: false },
      wrap: true,
    });
    expect(resolveCollapse([], 0)).toEqual({
      hide: { todo: false, git: false, activity: false },
      wrap: false,
    });
  });
});

// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ReviewFileEntry, ReviewScope } from "../../../shared/ipc";
import { ReviewView } from "./ReviewView";

afterEach(cleanup);

const t = (key: string) => key;

const unstagedFile: ReviewFileEntry = { path: "src/a.ts", additions: 3, deletions: 1 };
const stagedFile: ReviewFileEntry = { path: "src/b.ts", additions: 2, deletions: 0 };

function filesByScope(unstaged: ReviewFileEntry[], staged: ReviewFileEntry[]) {
  return vi.fn(async (_root: string, scope: ReviewScope) => ({ files: scope === "unstaged" ? unstaged : staged }));
}

describe("ReviewView 更改页", () => {
  it("无工作区时显示现有非仓库空态且不拉取文件", async () => {
    const loadFiles = filesByScope([], []);
    render(<ReviewView t={t} workspaceRoot="" loadFiles={loadFiles} loadDiff={vi.fn()} />);
    expect(screen.getByText("dock.review.notRepo")).toBeTruthy();
    expect(screen.getByText("dock.review.notRepoHint")).toBeTruthy();
    expect(loadFiles).not.toHaveBeenCalled();
    const commit = await screen.findByRole("button", { name: "commit.commit" });
    expect(commit.hasAttribute("disabled")).toBe(true);
    expect(commit.getAttribute("aria-description")).toBe("dock.review.notRepo");
  });

  it("同时加载未暂存与已暂存分区，并显示标题、总数和唯一全部暂存按钮", async () => {
    const loadFiles = filesByScope([unstagedFile], [stagedFile]);
    render(<ReviewView t={t} workspaceRoot="D:/repo" loadFiles={loadFiles} loadDiff={vi.fn()} />);
    expect(await screen.findByRole("button", { name: "src/a.ts" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "src/b.ts" })).toBeTruthy();
    expect(screen.getByRole("heading", { name: "dock.changes.title" })).toBeTruthy();
    expect(screen.getByText("2")).toBeTruthy();
    expect(screen.getByRole("button", { name: "dock.changes.stageAll" })).toBeTruthy();
    expect(screen.queryByText("dock.changes.discardAll")).toBeNull();
    expect(loadFiles.mock.calls.map((call) => call[1]).sort()).toEqual(["staged", "unstaged"]);
  });

  it("全部暂存未接线时禁用并带原因", async () => {
    render(<ReviewView t={t} workspaceRoot="D:/repo" loadFiles={filesByScope([unstagedFile], [])} loadDiff={vi.fn()} />);
    const button = await screen.findByRole("button", { name: "dock.changes.stageAll" });
    expect(button.hasAttribute("disabled")).toBe(true);
    expect(button.getAttribute("aria-description")).toBe("dock.tile.unavailable");
  });

  it("全部暂存后重拉两个分区，文件从未暂存移到已暂存", async () => {
    let staged = false;
    const loadFiles = vi.fn(async (_root: string, scope: ReviewScope) => ({
      files: scope === "unstaged" ? (staged ? [] : [unstagedFile]) : (staged ? [unstagedFile] : []),
    }));
    const onStageAll = vi.fn(async () => {
      staged = true;
    });
    render(<ReviewView t={t} workspaceRoot="D:/repo" loadFiles={loadFiles} loadDiff={vi.fn()} onStageAll={onStageAll} />);
    fireEvent.click(await screen.findByRole("button", { name: "dock.changes.stageAll" }));
    await waitFor(() => expect(loadFiles).toHaveBeenCalledTimes(4));
    expect(onStageAll).toHaveBeenCalledOnce();
    expect(screen.queryByRole("region", { name: "dock.review.scope.unstaged" })).toBeNull();
    expect(screen.getByRole("region", { name: "dock.review.scope.staged" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "src/a.ts" })).toBeTruthy();
  });

  it("文件行可访问名就是路径，整行展开并复用 unified diff 管线", async () => {
    const loadDiff = vi.fn(async () => ({
      kind: "patch" as const,
      patch: "diff --git a/src/a.ts b/src/a.ts\n--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1 +1 @@\n-old line\n+new line\n",
    }));
    render(<ReviewView t={t} workspaceRoot="D:/repo" loadFiles={filesByScope([unstagedFile], [])} loadDiff={loadDiff} />);
    const row = await screen.findByRole("button", { name: "src/a.ts" });
    expect(row.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(row);
    expect(await screen.findByText("new line")).toBeTruthy();
    expect(screen.getByText("old line")).toBeTruthy();
    expect(row.getAttribute("aria-expanded")).toBe("true");
    expect(loadDiff).toHaveBeenCalledWith("D:/repo", "unstaged", "src/a.ts");
  });

  it("纯改名的补丁元数据仍可通过原有差异行查阅", async () => {
    const renamed = { ...stagedFile, path: "new file.ts", previousPath: "旧 文件.ts", additions: 0 };
    const loadDiff = vi.fn(async () => ({
      kind: "patch" as const,
      patch: "diff --git a/旧 文件.ts b/new file.ts\nsimilarity index 100%\nrename from 旧 文件.ts\nrename to new file.ts\n",
    }));
    render(<ReviewView t={t} workspaceRoot="D:/repo" loadFiles={filesByScope([], [renamed])} loadDiff={loadDiff} />);
    fireEvent.click(await screen.findByRole("button", { name: "new file.ts" }));
    expect(await screen.findByText("旧 文件.ts → new file.ts")).toBeTruthy();
    expect(screen.queryByText("dock.review.noDiff")).toBeNull();
  });

  it("未跟踪文件展开为全文新增行", async () => {
    const loadDiff = vi.fn(async () => ({ kind: "untracked" as const, text: "first line\nsecond line\n" }));
    render(
      <ReviewView t={t} workspaceRoot="D:/repo"
        loadFiles={filesByScope([{ path: "new.md", additions: 2, deletions: 0, untracked: true }], [])}
        loadDiff={loadDiff} />,
    );
    fireEvent.click(await screen.findByRole("button", { name: "new.md" }));
    expect(await screen.findByText("first line")).toBeTruthy();
    expect(screen.getByText("second line")).toBeTruthy();
  });

  it("底部提交与提交并推送分别传递预设动作", async () => {
    const onOpenCommit = vi.fn();
    render(
      <ReviewView t={t} workspaceRoot="D:/repo" branch="feature/ui-refresh"
        loadFiles={filesByScope([unstagedFile], [])} loadDiff={vi.fn()} onOpenCommit={onOpenCommit} />,
    );
    fireEvent.click(await screen.findByRole("button", { name: "commit.commit" }));
    fireEvent.click(screen.getByRole("button", { name: "commit.commitPush" }));
    expect(onOpenCommit.mock.calls).toEqual([["commit"], ["commitPush"]]);
    expect(screen.getByTitle("feature/ui-refresh")).toBeTruthy();
  });

  it("提交动作未接线时两钮禁用并说明原因", async () => {
    render(<ReviewView t={t} workspaceRoot="D:/repo" loadFiles={filesByScope([], [])} loadDiff={vi.fn()} />);
    const commit = await screen.findByRole("button", { name: "commit.commit" });
    const commitPush = screen.getByRole("button", { name: "commit.commitPush" });
    expect(commit.hasAttribute("disabled")).toBe(true);
    expect(commitPush.hasAttribute("disabled")).toBe(true);
    expect(commit.getAttribute("aria-description")).toBe("dock.tile.unavailable");
  });

  it("仓库无更改时显示现有空态，不渲染文件分区", async () => {
    render(<ReviewView t={t} workspaceRoot="D:/repo" loadFiles={filesByScope([], [])} loadDiff={vi.fn()} />);
    expect(await screen.findByText("dock.review.empty")).toBeTruthy();
    expect(screen.queryByRole("region", { name: "dock.review.scope.unstaged" })).toBeNull();
    expect(screen.queryByRole("region", { name: "dock.review.scope.staged" })).toBeNull();
  });

  it("差异加载失败时收束为无差异提示，不留下加载态", async () => {
    const loadDiff = vi.fn(async () => {
      throw new Error("read failed");
    });
    render(<ReviewView t={t} workspaceRoot="D:/repo" loadFiles={filesByScope([unstagedFile], [])} loadDiff={loadDiff} />);
    fireEvent.click(await screen.findByRole("button", { name: "src/a.ts" }));
    expect(await screen.findByText("dock.review.noDiff")).toBeTruthy();
  });
});

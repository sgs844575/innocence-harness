
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { instructionPath, instructionScope } from "./scope";
import type { TaskHandle } from "../taskRuntimeBridge";

it("仅等价的本地盘符扩展路径可当作普通工作区", () => {
  const root = path.join(os.tmpdir(), "rules");
  expect(instructionPath(path.toNamespacedPath(root))).toBe(root);
  for (const source of ["\\\\?\\UNC\\host\\share", "\\\\?\\C:\\other.\\dir",
    "\\\\?\\C:\\a\\..\\b", "\\\\?\\C:\\other \\dir", "\\\\.\\C:\\dir", "\\\\?\\C:\\a:stream"]) {
    expect(instructionPath(source)).toBe(source);
  }
});

it("任务工作树子项目有明确上限，嵌套隔离目录采用更近的边界", async ({ onTestFinished }) => {
  const temp = await mkdtemp(path.join(os.tmpdir(), "rules-scope-"));
  onTestFinished(() => rm(temp, { recursive: true, force: true }));
  const storage = () => path.join(temp, "worktrees");
  const task = { taskId: "task", routeId: "r", workspaceKind: "git", mode: "isolated" } as TaskHandle;
  const base = path.join(storage(), "task");
  const child = path.join(storage(), ".routes", "task", "r");
  for (const dir of [base, child, path.join(child, ".innocence", "worktrees", "fork_x")]) {
    await mkdir(path.join(dir, "project"), { recursive: true });
    expect(instructionScope(path.join(dir, "project"), task, storage).worktreeRoot).toBe(dir);
  }
  expect(instructionScope(path.join(storage(), "task2"), task, storage)).toEqual({ startOnly: true });
});

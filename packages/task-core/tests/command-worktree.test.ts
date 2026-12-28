import path from "node:path";
import { describe, expect, it } from "vitest";
import { recordedWorktreePath, taskWorktreePath } from "../src";

const dir = path.resolve("worktrees");
const task = "task_1";
const main = { routeId: "main", parentRouteId: null, workspaceRoot: path.join(dir, task) };
const fork = { routeId: "r2", parentRouteId: "main", workspaceRoot: path.join(dir, ".routes", task, "r2", "projects", "demo") };

describe("工作树根与项目范围", () => {
  it("旧主路由仍使用登记根，子路由以项目根核验后返回登记根", () => {
    expect(recordedWorktreePath(dir, task, main)).toBe(main.workspaceRoot);
    expect(taskWorktreePath(dir, task, "r2")).toBe(path.join(dir, ".routes", task, "r2"));
    expect(recordedWorktreePath(dir, task, fork, "projects/demo")).toBe(path.join(dir, ".routes", task, "r2"));
    const legacy = { ...fork, workspaceRoot: path.join(dir, task, "r2") };
    expect(recordedWorktreePath(dir, task, legacy)).toBe(legacy.workspaceRoot);
  });

  it("拒绝项目记录丢失、改指同仓其他项目和伪造的工作树归属", () => {
    expect(() => recordedWorktreePath(dir, task, fork)).toThrow();
    expect(() => recordedWorktreePath(dir, task, fork, "projects/other")).toThrow();
    expect(() => recordedWorktreePath(dir, "other", main)).toThrow();
    expect(() => taskWorktreePath(dir, task, "../main")).toThrow();
  });

  it.each(["", "/absolute", "../demo", "projects/../projects/demo", "projects//demo",
    "projects\\demo", "projects/.Git /data", "C:/demo"])("拒绝不安全或非规范的前缀 %s", (projectPath) => {
    const route = { ...main, workspaceRoot: path.resolve(main.workspaceRoot, projectPath) };
    expect(() => recordedWorktreePath(dir, task, route, projectPath)).toThrow();
  });
});

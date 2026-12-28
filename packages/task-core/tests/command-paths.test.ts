import { describe, expect, it, vi } from "vitest";
import path from "node:path";
import { patchesOf } from "../src/command-shared.ts";
import { isGitInternal, reduceTask, taskCreatedEvent, type FileSnapshotRef, type TaskDiffPort, type TaskFilePatch } from "../src/index.ts";

const ref = (path: string): FileSnapshotRef => ({ path, hash: "1".repeat(64), exists: true, binary: true, mode: null });
const ordinary = ref("child/.gitignore");
const unsafe = ref("child/.Git. /index");

function review(diff: TaskDiffPort["diff"]) {
  const state = reduceTask([taskCreatedEvent({ taskId: "task", sessionId: "session", routeId: "main",
    workspaceRoot: "project", baselineCheckpointId: "checkpoint" })]);
  const route = state.routes.get(state.activeRouteId)!;
  return patchesOf({
    store: {
      readCheckpoint: async () => ({
        checkpointId: route.checkpointId, taskId: state.taskId, routeId: route.routeId, turnId: "",
        files: [ref(".git/index"), ref("child/.git"), unsafe, ordinary],
      }),
      getObject: async () => { throw new Error("unexpected content read"); },
    },
    workspace: { scan: async () => ({ root: route.workspaceRoot, files: [ref("a/.git/index"), unsafe, ordinary] }) },
    diff: { diff },
  }, state.taskId, state, route);
}

describe("任务补丁中的元数据路径", () => {
  it("旧布局的嵌套分叉工作树不进入主审查，独立分叉不能隐藏项目同名目录", async () => {
    const workspaceRoot = path.resolve("fixtures", "task");
    const state = reduceTask([taskCreatedEvent({ taskId: "task", sessionId: "session", routeId: "main",
      mode: "isolated", workspaceKind: "git", workspaceRoot, baselineCheckpointId: "checkpoint" })]);
    const route = state.routes.get("main")!;
    const routes = new Map(state.routes);
    routes.set("old", { ...route, routeId: "old", parentRouteId: "main", workspaceRoot: path.join(workspaceRoot, "old") });
    routes.set("new", { ...route, routeId: "new", parentRouteId: "main", workspaceRoot: path.resolve("other", "new") });
    const files = [ref("old/child.bin"), ref("old-project/a.bin"), ref("new/local.bin")];
    const diff = vi.fn<TaskDiffPort["diff"]>(async () => []);
    await patchesOf({
      store: {
        readCheckpoint: async () => ({ taskId: state.taskId, routeId: "main", checkpointId: "checkpoint", turnId: "", files }),
        getObject: async () => { throw new Error("unexpected content read"); },
      },
      workspace: { scan: async () => ({ root: workspaceRoot, files }) },
      diff: { diff },
    }, state.taskId, { ...state, routes }, route);
    expect(diff.mock.calls[0]![0].before.files).toEqual(files.slice(1));
    expect(diff.mock.calls[0]![0].after.files).toEqual(files.slice(1));
  });

  it("按完整路径段识别仓库元数据，兼容大小写、尾随点和空格、两种目录分隔符", () => {
    for (const path of [".git", ".GIT/config", "a/.Git", "a/.git... /index", "a\\.GIt .\\index", "a/.git:stream"]) {
      expect(isGitInternal(path), path).toBe(true);
    }
    for (const path of [".gitignore", "a/.gitmodules", "a/.git-backup/index", "tools.git/index", "a/.gitattributes"]) {
      expect(isGitInternal(path), path).toBe(false);
    }
  });

  it("旧检查点和即时扫描都先过滤，再交给差异端口，避免把历史元数据误判为删除", async () => {
    const diff = vi.fn<TaskDiffPort["diff"]>(async () => []);
    await review(diff);
    expect(diff).toHaveBeenCalledWith(expect.objectContaining({
      before: expect.objectContaining({ files: [ordinary] }), after: expect.objectContaining({ files: [ordinary] }),
    }));
  });

  it("拒绝差异端口注入的越界路径、元数据路径和路径不一致的补丁", async () => {
    const patch: TaskFilePatch = {
      path: ordinary.path, before: ordinary, after: { ...ordinary, hash: "2".repeat(64) }, binary: true, hunks: [],
    };
    for (const item of [
      ...[unsafe.path, "../outside", "a\\b", "/index", "C:/data", "a:stream", "a\0b"].map((path) => ({
        ...patch, path, before: ref(path), after: { ...ref(path), hash: "2".repeat(64) },
      })),
      { ...patch, before: unsafe },
      { ...patch, after: unsafe },
      { ...patch, binary: false, hunks: [
        { path: unsafe.path, before: "one", after: "two", context: [], ref: "ref", status: "pending" as const },
      ] },
    ]) {
      await expect(review(async () => [item])).rejects.toMatchObject({ code: "invalid-request" });
    }
  });
});

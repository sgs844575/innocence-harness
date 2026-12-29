import { describe, expect, it, vi } from "vitest";
import type { AutomationRunLocation, AutomationRunView } from "../../../../../shared/automationIpc";
import type { TaskGetResponse, TaskHunkDto } from "../../../../../shared/taskIpc";
import { canLocate, checkedLocation, jumpFor, recentRuns } from "./historyModel";
import { readTaskReview, reviewFiles } from "./taskReviewModel";

const run: AutomationRunView = {
  id: "run-1", sessionId: "original", trigger: "schedule", status: "completed",
  reservedAt: 0, startedAt: 0, endedAt: 2,
};
const turn: AutomationRunLocation = {
  kind: "turn", sessionId: run.sessionId, messageId: "reply", turn: 2, changes: "files", partial: true, fileCount: 2,
};
const task: AutomationRunLocation = { kind: "task", sessionId: run.sessionId, taskId: "job", routeId: "work" };

describe("自动化历史定位", () => {
  it("遵循宿主最新在先顺序、最多一百项，拒绝重复运行引用", () => {
    const data = Array.from({ length: 102 }, (_, i) => ({ ...run, id: "row-" + i }));
    expect(recentRuns(data)).toEqual(data.slice(0, 100));
    expect(() => recentRuns([run, run])).toThrow();
  });

  it("时间零点也是真实开始，未开始、排队和运行中均不查询产物", () => {
    expect(canLocate(run)).toBe(true);
    expect(canLocate({ ...run, status: "unknown" })).toBe(true);
    expect(canLocate({ ...run, startedAt: undefined, status: "cancelled" })).toBe(false);
    for (const status of ["reserved", "running", "interrupted"] as const) expect(canLocate({ ...run, status })).toBe(false);
  });

  it("只有同一原目标的真实回执可定位；消息编号重建采用最新值，任务无原轮入口", () => {
    const fresh = { ...turn, turn: 4, messageId: "reloaded" };
    expect(jumpFor("job", run, turn, fresh, "chat")).toEqual({
      id: "job", runId: run.id, mode: "chat", location: fresh,
    });
    expect(jumpFor("job", run, turn, fresh, "review")?.location).toEqual(fresh);
    expect(jumpFor("job", run, turn, { ...turn, sessionId: "other" }, "chat")).toBeUndefined();
    expect(jumpFor("job", run, turn, task, "review")).toBeUndefined();
    expect(jumpFor("job", run, task, task, "chat")).toBeUndefined();
    expect(jumpFor("job", run, task, task, "review")?.location).toEqual(task);
    expect(jumpFor("job", run, task, { ...task, routeId: "other" }, "review")).toBeUndefined();
    expect(jumpFor("job", run, task, { ...task, taskId: "other" }, "review")).toBeUndefined();
  });

  it("原轮存在但证据不完整可查聊天，不把未核实或空结果当文件审查", () => {
    const unverified = { ...turn, changes: "unverified" as const, fileCount: 0 };
    expect(jumpFor("job", run, turn, unverified, "chat")?.location).toEqual(unverified);
    expect(jumpFor("job", run, turn, unverified, "review")).toBeUndefined();
    expect(checkedLocation(run, { ...turn, fileCount: 0 }).kind).toBe("unavailable");
    expect(checkedLocation(run, { ...turn, messageId: "" }).kind).toBe("unavailable");
    expect(checkedLocation(run, { ...turn, sessionId: "other" })).toEqual({ kind: "unavailable", reason: "target" });
  });
});

const hunk: TaskHunkDto = {
  path: "src/tool.ts", ref: "one", before: "remove\r\n", after: "add\n\n", context: ["same"], status: "pending",
};
const snapshot: TaskGetResponse = {
  taskId: task.taskId, sessionId: task.sessionId, activeRouteId: task.routeId,
  mode: "baseline", status: "running", workspaceKind: "snapshot", version: "v1",
};

describe("只读任务审查", () => {
  it("按真实文件顺序聚合同路径区块，计数去掉终止符，不把上下文当作改动", () => {
    const changes = reviewFiles({
      changedFiles: ["bin", hunk.path],
      hunks: [hunk, { ...hunk, ref: "two", before: "old", after: "" }, {
        ...hunk, ref: "bin", path: "bin", before: "", after: "",
        fileChange: { reason: "binary", beforeHash: null, afterHash: "abc" },
      }],
    });
    expect(changes.partial).toBe(false);
    expect(changes.files.map((file) => file.path)).toEqual(["bin", hunk.path]);
    expect(changes.files[0]?.reason).toBe("binary");
    expect(changes.files[1]).toMatchObject({ additions: 2, deletions: 2 });
    expect(changes.files[1]?.hunks).toHaveLength(2);
  });

  it("无变更必须来自完整空响应，路径和区块不一致时明确标记且不展示无归属的片段", () => {
    expect(reviewFiles({ changedFiles: [], hunks: [] })).toEqual({ files: [], partial: false });
    expect(reviewFiles({ changedFiles: [], hunks: [hunk] })).toEqual({ files: [], partial: true });
    const incomplete = reviewFiles({ changedFiles: ["other"], hunks: [hunk] });
    expect(incomplete.partial).toBe(true);
    expect(incomplete.files[0]?.hunks).toEqual([]);
    expect(() => reviewFiles({} as never)).toThrow();
  });

  it.each(["taskId", "sessionId", "activeRouteId"] as const)("首次 %s 不匹配不查差异，复读不匹配丢弃差异", async (field) => {
    const mismatch = { ...snapshot, [field]: "other" };
    const getTask = vi.fn().mockResolvedValue(mismatch);
    const changes = vi.fn().mockResolvedValue({ changedFiles: [hunk.path], hunks: [hunk] });
    expect(await readTaskReview({ getTask, changes }, task, () => true)).toEqual({ phase: "stale" });
    expect(changes).not.toHaveBeenCalled();
    getTask.mockResolvedValueOnce(snapshot);
    expect(await readTaskReview({ getTask, changes }, task, () => true)).toEqual({ phase: "stale" });
    expect(changes).toHaveBeenCalledExactlyOnceWith({ taskId: task.taskId, routeId: task.routeId });
  });

  it("查询期间切换时不再发送后续请求，版本变化不能显示原始片段", async () => {
    let active = true;
    const getTask = vi.fn(async () => { active = false; return snapshot; });
    const changes = vi.fn().mockResolvedValue({ changedFiles: [hunk.path], hunks: [hunk] });
    expect(await readTaskReview({ getTask, changes }, task, () => active)).toBeUndefined();
    expect(changes).not.toHaveBeenCalled();
    getTask.mockResolvedValueOnce(snapshot).mockResolvedValueOnce({ ...snapshot, version: "v2" });
    expect(await readTaskReview({ getTask, changes }, task, () => true)).toEqual({ phase: "stale" });
  });
});

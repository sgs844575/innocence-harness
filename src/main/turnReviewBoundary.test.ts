import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { StoredTurnReview } from "@innocenceharness/task-workspace";
import { filterTurnReview, turnReviewBoundary } from "./turnReviewBoundary";
import { APP_DATA_ENTRIES } from "./userDataRoot";

let parent: string;
let data: string;
let cache: string;
const roots = { dataRoot: () => data, cacheRoot: () => cache };
const forRoot = (workspaceRoot: string) => turnReviewBoundary(roots, { sessionId: "session", workspaceRoot });

beforeEach(async () => {
  parent = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "review-boundary-")));
  vi.spyOn(os, "homedir").mockReturnValue(path.join(parent, "home"));
  data = path.join(parent, "custom");
  cache = path.join(parent, "profile");
  await fs.mkdir(data);
  await fs.mkdir(cache);
});
afterEach(async () => {
  vi.restoreAllMocks();
  await fs.rm(parent, { recursive: true, force: true });
});

describe("普通会话文件范围", () => {
  it("项目包含数据根时仅阻止已知私有项，支持不存在的文件，保留合法同名前缀", async () => {
    const access = await forRoot(parent);
    expect(access).toBeDefined();
    for (const item of [...APP_DATA_ENTRIES, "content", "workbench", "window-state.json", "data-root.json", "tmp"]) {
      expect(await access!.allows("custom/" + item)).toBe(false);
      expect(await access!.allows("custom/" + item + "/child")).toBe(false);
    }
    expect(await access!.allows("custom/nested/project.ts")).toBe(true);
    for (const name of ["budgets.json", "budgets.json.ownership"]) {
      expect(await access!.allows("custom/" + name)).toBe(false);
      expect(await access!.allows("custom/" + name + ".1e5a06f3-ef34-4173-89af-b99a67f7b645.tmp")).toBe(false);
      expect(await access!.allows("custom/" + name + "-copy")).toBe(true);
    }
    expect(await access!.allows("custom/tasks-copy/task.json")).toBe(true);
    expect(await access!.allows("profile-copy/copy")).toBe(true);
    expect(await access!.allows("profile/current")).toBe(false);
    expect(await access!.allows("../other")).toBe(false);
  });

  it("物理数据根和缓存根可经联接定位，受管子目录重定向后也不可作为工作区", async () => {
    const actualData = data;
    const actualCache = cache;
    data = path.join(parent, "data-link");
    cache = path.join(parent, "profile-link");
    await fs.symlink(actualData, data, "junction");
    await fs.symlink(actualCache, cache, "junction");
    expect(await forRoot(path.join(actualData, "tasks", "x"))).toBeUndefined();
    expect(await forRoot(path.join(actualCache, "sub"))).toBeUndefined();
    const linkedWorkbench = path.join(parent, "mapped");
    await fs.mkdir(linkedWorkbench);
    await fs.symlink(linkedWorkbench, path.join(actualData, "workbench"), "junction");
    expect(await forRoot(linkedWorkbench)).toBeUndefined();
    expect(await (await forRoot(parent))?.allows("mapped/file")).toBe(false);
  });

  it("授权只覆盖当前会话的暂存根，不能通过联接点把例外改指其他会话", async () => {
    const tmp = path.join(parent, "home", ".innocence", "tmp");
    const scratch = path.join(tmp, "session");
    await fs.mkdir(scratch, { recursive: true });
    expect(await (await forRoot(scratch))?.allows("source/file")).toBe(true);
    expect(await forRoot(tmp)).toBeUndefined();
    const other = path.join(tmp, "other");
    await fs.rename(scratch, other);
    await fs.symlink(other, scratch, "junction");
    expect(await forRoot(scratch)).toBeUndefined();
    expect(await forRoot(other)).toBeUndefined();
  });

  it("普通项目缺失时仍能查看旧历史，获准记录保持原样，受限项从旧记录剔除", async () => {
    const record: StoredTurnReview = {
      sessionId: "session", routeId: "main", turnId: "t", version: "v", workspaceRoot: path.join(data, "ordinary"),
      issues: [], files: [{ path: "file", sources: ["edit"], beforeHash: "before", afterHash: "after" }],
    };
    expect(await filterTurnReview(roots, record)).toBe(record);
    const privateRecord = { ...record, workspaceRoot: path.join(data, "sessions") };
    expect(await filterTurnReview(roots, privateRecord)).toMatchObject({ files: [], issues: ["ignored"] });
    expect(privateRecord.files).toHaveLength(1);
  });
});

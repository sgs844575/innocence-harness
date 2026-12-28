// 文件级审查通过真实任务运行时、检查点、对象库与工作区验证。
import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { createTaskCliRuntime } from "@innocenceharness/task-cli";
import type { TaskCommandService } from "@innocenceharness/task-core";
import { createGitAdapter } from "@innocenceharness/task-git";
import { sha256Bytes } from "@innocenceharness/task-workspace";

const run = promisify(execFile);
const tempDirs: string[] = [];
afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

type Bytes = Buffer | null;
type Change = { path: string; reason: "binary" | "large" | "empty"; before: Bytes; after: Bytes };
const binary = (value: number) => Buffer.from([0xff, 0, value, 0x80]);
const large = (value: string) => Buffer.alloc(1024 * 1024 + 1, value);
const empty = Buffer.alloc(0);
const changes: Change[] = [
  { path: "add.bin", reason: "binary", before: null, after: binary(2) },
  { path: "add.txt", reason: "large", before: null, after: large("b") },
  { path: "change.bin", reason: "binary", before: binary(1), after: binary(2) },
  { path: "change.txt", reason: "large", before: large("a"), after: large("b") },
  { path: "delete.bin", reason: "binary", before: binary(1), after: null },
  { path: "delete.txt", reason: "large", before: large("a"), after: null },
  { path: "empty-add", reason: "empty", before: null, after: empty },
  { path: "empty-delete", reason: "empty", before: empty, after: null },
];
const hash = (bytes: Bytes) => bytes === null ? null : sha256Bytes(bytes);

async function write(root: string, name: string, bytes: Bytes) {
  const filename = path.join(root, name);
  if (bytes === null) await fs.rm(filename, { force: true });
  else await fs.writeFile(filename, bytes);
}

async function expectFile(root: string, name: string, bytes: Bytes) {
  const filename = path.join(root, name);
  if (bytes === null) await expect(fs.stat(filename)).rejects.toMatchObject({ code: "ENOENT" });
  else expect((await fs.readFile(filename)).equals(bytes), name).toBe(true);
}

async function fixture() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "ic-file-review-"));
  tempDirs.push(dir);
  const workspaceRoot = path.join(dir, "project");
  const storageDir = path.join(dir, "tasks");
  await fs.mkdir(workspaceRoot);
  for (const file of changes) await write(workspaceRoot, file.path, file.before);
  const open = async () => (await createTaskCliRuntime({ storageDir })).service;
  return { workspaceRoot, open };
}

async function prepareRepository(root: string) {
  const git = (...args: string[]) => run("git", args, { cwd: root, windowsHide: true });
  await git("init", "-b", "main");
  await git("config", "core.autocrlf", "false");
  await git("config", "core.hooksPath", path.join(root, ".git", "empty-hooks"));
  // 同一路径在提交、暂存区和工作区各有不同字节，任务必须按启动时的工作区还原。
  await write(root, "change.bin", binary(0));
  await git("add", "-f", "--", ".");
  await git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgSign=false",
    "commit", "-m", "test(任务): 初始化临时仓库");
  await write(root, "change.bin", binary(9));
  await git("add", "--", "change.bin");
  await write(root, "change.bin", binary(1));
  await write(root, "local-only", binary(8));
  // 只改第二个跟踪文件的时间，让可选索引刷新可观测。拍快照前不能先执行状态查询。
  const stamp = new Date("2001-02-03T04:05:06.000Z");
  await fs.utimes(path.join(root, "change.txt"), stamp, stamp);
  const index = path.join(root, ".git", "index");
  const snapshot = await fs.readFile(index);
  const baseline = await createGitAdapter().captureBaseline(root);
  expect(await fs.readFile(index)).toEqual(snapshot);
  expect(baseline.entries).toContainEqual(expect.objectContaining({ path: "change.bin", staged: true, dirty: true }));
  expect(baseline.entries.some((entry) => entry.path === "change.txt")).toBe(false);
  return async () => {
    expect(await fs.readFile(index)).toEqual(snapshot);
    await expectFile(root, "local-only", binary(8));
  };
}

async function checkReview(service: TaskCommandService, taskId: string, routeId: string) {
  const patches = await service.getChanges(taskId, routeId);
  const hunks = await service.listHunks(taskId, routeId);
  expect(patches).toHaveLength(changes.length);
  expect(new Set(hunks.map((hunk) => hunk.ref)).size).toBe(changes.length);
  expect(hunks).toHaveLength(changes.length);
  for (const file of changes) {
    const hunk = hunks.find((item) => item.path === file.path);
    expect(hunk).toMatchObject({
      before: "", after: "", status: "pending",
      fileChange: { reason: file.reason, beforeHash: hash(file.before), afterHash: hash(file.after) },
    });
    expect(patches.find((item) => item.path === file.path)?.hunks).toEqual([hunk]);
  }
  return hunks;
}

async function expectBlocked(service: TaskCommandService, taskId: string, routeId: string, count: number) {
  const error = { code: "completion-gate", details: { gate: { unreviewedChanges: count } } };
  expect(await service.get(taskId)).toMatchObject({ unreviewedChanges: count });
  await expect(service.complete({ taskId, confirmValidationFailure: true })).rejects.toMatchObject(error);
  await expect(service.applyAccepted(taskId, routeId)).rejects.toMatchObject(error);
}

describe("任务文件级审查", () => {
  it("普通目录的每处整文件变更都须审查，按精确字节还原，重启后旧决定不能跳过新改动", async () => {
    const { workspaceRoot, open } = await fixture();
    const service = await open();
    const { taskId, routeId } = await service.start({ workspaceRoot, mode: "baseline" });
    for (const file of changes) await write(workspaceRoot, file.path, file.after);
    const hunks = await checkReview(service, taskId, routeId);
    await expectBlocked(service, taskId, routeId, changes.length);
    await service.review({ taskId, routeId, hunkRef: hunks.map((h) => h.ref), status: "accepted" });
    for (const file of changes) await expectFile(workspaceRoot, file.path, file.after);
    const changed = hunks.find((h) => h.path === "change.bin")!;
    const expectedVersion = (await service.get(taskId)).version!;
    await write(workspaceRoot, changed.path, binary(3));
    const stale = { taskId, routeId, hunkRef: changed.ref, expectedVersion };
    await expect(service.review({ ...stale, status: "accepted" })).rejects.toMatchObject({ code: "hunk-not-found" });
    await expect(service.restore(stale)).rejects.toMatchObject({ code: "hunk-not-found" });
    await expectFile(workspaceRoot, changed.path, binary(3));

    const restarted = await open();
    expect(await restarted.recover(taskId)).toMatchObject({ unreviewedChanges: 1 });
    await expectBlocked(restarted, taskId, routeId, 1);
    const current = await restarted.listHunks(taskId, routeId);
    const pending = current.filter((h) => h.status === "pending");
    expect(pending).toEqual([expect.objectContaining({ path: changed.path })]);
    expect(pending[0]!.ref).not.toBe(changed.ref);
    for (const hunk of current) {
      await restarted.restore({
        taskId, routeId, hunkRef: hunk.ref, expectedVersion: (await restarted.get(taskId)).version!,
      });
    }
    for (const file of changes) await expectFile(workspaceRoot, file.path, file.before);
    expect(await restarted.listHunks(taskId, routeId)).toEqual([]);
    await write(workspaceRoot, "add.bin", binary(2));
    const replayed = await open();
    expect(await replayed.recover(taskId)).toMatchObject({ unreviewedChanges: 1 });
    const [again] = await replayed.listHunks(taskId, routeId);
    expect(again).toMatchObject({ path: "add.bin", status: "pending" });
    await replayed.review({ taskId, routeId, hunkRef: again!.ref, status: "accepted" });
    await expect(replayed.complete({ taskId, confirmValidationFailure: false })).resolves.toBeUndefined();
    expect(await replayed.applyAccepted(taskId, routeId)).toEqual({ applied: ["add.bin"], conflicts: [] });
  }, 120_000);

  it("隔离任务恢复脏基线，精确重放审查决定，原工作区冲突时整批拒写，确认后只应用已接受文件", async () => {
    const { workspaceRoot, open } = await fixture();
    const assertPreserved = await prepareRepository(workspaceRoot);
    const service = await open();
    const { taskId, routeId, workspaceRoot: isolated } = await service.start({ workspaceRoot, mode: "isolated" });
    expect(await fs.realpath(isolated)).not.toBe(await fs.realpath(workspaceRoot));
    await expectFile(isolated, "change.bin", binary(1));
    await write(isolated, "change.bin", binary(2));
    const [first] = await service.listHunks(taskId, routeId);
    expect(first).toMatchObject({ path: "change.bin", fileChange: { reason: "binary" } });
    await service.review({ taskId, routeId, hunkRef: first!.ref, status: "accepted" });
    await service.restore({ taskId, routeId, hunkRef: first!.ref, expectedVersion: (await service.get(taskId)).version! });
    await expectFile(isolated, "change.bin", binary(1));
    await expectFile(workspaceRoot, "change.bin", binary(1));
    await assertPreserved();

    // 显式崩溃恢复重放检查点。此前已还原的同一修改再现时必须重审。
    await write(isolated, "change.txt", large("x"));
    const recovered = await open();
    expect(await recovered.recover(taskId)).toMatchObject({ unreviewedChanges: 0 });
    await expectFile(isolated, "change.txt", large("a"));
    for (const file of changes) await write(isolated, file.path, file.after);
    const hunks = await checkReview(recovered, taskId, routeId);
    await expectBlocked(recovered, taskId, routeId, changes.length);
    await recovered.review({ taskId, routeId, hunkRef: hunks.map((h) => h.ref), status: "accepted" });
    // 同样的新增字节出现在另一条路径，不能借用 add.bin 的批准。
    await write(isolated, "discard.bin", binary(2));
    const [discard] = (await recovered.listHunks(taskId, routeId)).filter((h) => h.status === "pending");
    expect(discard).toMatchObject({ path: "discard.bin" });
    await recovered.restore({
      taskId, routeId, hunkRef: discard!.ref, expectedVersion: (await recovered.get(taskId)).version!,
    });
    await expectFile(isolated, "discard.bin", null);

    // 正常重启只重读事件，不重建工作树。原已接受的修改变成删除，不能继承批准。
    const restarted = await open();
    const reviewed = await restarted.listHunks(taskId, routeId);
    expect(reviewed).toEqual(hunks.map((h) => ({ ...h, status: "accepted" })));
    expect((await restarted.getChanges(taskId, routeId)).flatMap((file) => file.hunks)).toEqual(reviewed);
    const old = reviewed.find((h) => h.path === "change.txt")!;
    await write(isolated, old.path, null);
    await expectBlocked(restarted, taskId, routeId, 1);
    await expect(restarted.restore({
      taskId, routeId, hunkRef: old.ref, expectedVersion: (await restarted.get(taskId)).version!,
    })).rejects.toMatchObject({ code: "hunk-not-found" });
    await expectFile(isolated, old.path, null);
    const replacement = large("c");
    await write(isolated, old.path, replacement);
    const [next] = (await restarted.listHunks(taskId, routeId)).filter((h) => h.status === "pending");
    expect(next).toMatchObject({ path: old.path, fileChange: { reason: "large", afterHash: hash(replacement) } });
    expect(next!.ref).not.toBe(old.ref);
    await restarted.review({ taskId, routeId, hunkRef: next!.ref, status: "accepted" });
    await expect(restarted.complete({ taskId, confirmValidationFailure: false })).resolves.toBeUndefined();

    const preflight = () => restarted.applyAccepted(taskId, routeId, { dryRun: true });
    expect(await preflight()).toEqual({ applied: [], conflicts: [] });
    for (const file of changes) await expectFile(workspaceRoot, file.path, file.before);
    await assertPreserved();
    const manual = binary(7);
    await write(workspaceRoot, "delete.bin", manual);
    const blocked = {
      applied: [],
      conflicts: [{ path: "delete.bin", expected: hash(binary(1)), actual: hash(manual) }],
    };
    expect(await preflight()).toEqual(blocked);
    expect(await restarted.applyAccepted(taskId, routeId)).toEqual(blocked);
    for (const file of changes) {
      await expectFile(workspaceRoot, file.path, file.path === "delete.bin" ? manual : file.before);
    }
    await assertPreserved();

    await write(workspaceRoot, "delete.bin", binary(1));
    const applied = await restarted.applyAccepted(taskId, routeId);
    expect(applied.conflicts).toEqual([]);
    expect(applied.applied.sort()).toEqual(changes.map((file) => file.path).sort());
    for (const file of changes) {
      await expectFile(workspaceRoot, file.path, file.path === old.path ? replacement : file.after);
    }
    await expectFile(workspaceRoot, "discard.bin", null);
    await assertPreserved();
  }, 120_000);
});

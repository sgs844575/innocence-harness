import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { openSecureStorage } from "@innocenceharness/secure-storage-node";
import { createGitAdapter } from "@innocenceharness/task-git";
import {
  createTurnReviewStore, sha256Bytes, turnReviewDiff, type TurnReviewStore,
} from "@innocenceharness/task-workspace";
import type { TurnReviewCommand, TurnReviewSelection, TurnReviewView } from "../shared/turnReviewIpc";
import { createTurnRestoreService, type TurnRestorePorts } from "./turnRestore";

const query = { sessionId: "session", messageId: "message" };
const identity = { sessionId: query.sessionId, routeId: "main", turnId: "original" };
const before = "\uFEFF旧\r\n桥\n原始\r\n间隔\n末行";
const after = "\uFEFF新\r\n桥\n当前\r\n间隔\n更新";
const partial = before.replace("原始", "当前");
const hash = (text: string) => sha256Bytes(Buffer.from(text));
const error = (reason: string) => ({ state: "error", reason });
let temp: string;
let root: string;
let store: TurnReviewStore;
let service: ReturnType<typeof createTurnRestoreService>;
let ports: TurnRestorePorts;
let permit: ReturnType<typeof vi.fn<TurnRestorePorts["permit"]>>;
let apply: ReturnType<typeof vi.fn<TurnRestorePorts["apply"]>>;
const read = (name = "a") => fs.readFile(path.join(root, name), "utf8");
const put = (text: string) => fs.writeFile(path.join(root, "a"), text, "utf8");

async function restart() {
  service?.dispose();
  const storage = await openSecureStorage(path.join(temp, "private"), { dirs: ["objects", "checkpoints", "temp", "locks"] });
  store = createTurnReviewStore(storage);
  service = createTurnRestoreService(ports);
}

beforeEach(async () => {
  temp = await fs.mkdtemp(path.join(os.tmpdir(), "turn-parts-"));
  root = path.join(await fs.realpath(temp), "project");
  await fs.mkdir(root);
  permit = vi.fn(async () => true);
  apply = vi.fn(createGitAdapter().applyAccepted);
  ports = {
    async withRecord(_query, use) { return use((await store.get(identity))!, store); },
    async current() { return true; },
    async withWorkspace(workspace, run) {
      if (workspace !== root) throw new Error("Invalid scope");
      return run();
    },
    permit, apply,
  };
  await restart();
  const files = ["a", "b"].map((name) => ({
    path: name, sources: ["edit" as const], before: Buffer.from(before), after: Buffer.from(after),
  }));
  for (const file of files) await fs.writeFile(path.join(root, file.path), file.after);
  await store.save({ ...identity, workspaceRoot: root, issues: [], files });
});

afterEach(async () => {
  service?.dispose();
  vi.restoreAllMocks();
  await fs.rm(temp, { recursive: true, force: true, maxRetries: 3 });
});

async function review(hidden = false) {
  const row = (await store.get(identity))!;
  const files = row.files.map(({ path, sources }) => ({
    path, sources, change: "modified" as const,
    ...(hidden ? { kind: "large" as const, hunks: [] } : turnReviewDiff(path, Buffer.from(before), Buffer.from(after))),
  }));
  return service.decorate(query, row, { state: "recorded", issues: [], files }, store);
}

function select(view: TurnReviewView, hunks: number[] = [], whole: number[] = []): TurnReviewSelection {
  return {
    ...query, version: view.version!, fileIds: whole.map((index) => view.files[index].id!),
    ...(hunks.length ? { parts: [{
      fileId: view.files[0].id!, hunkIds: hunks.map((index) => view.files[0].hunks[index].id!),
    }] } : {}),
  };
}

const command = (request: TurnReviewCommand, owner = 1) => service.command(owner, request);
async function prepare(selection: TurnReviewSelection, owner = 1) {
  const reply = await command({ action: "prepare", ...selection }, owner);
  if (reply.state !== "approval") throw new Error("Missing approval");
  return { reply, answer: { ...query, action: "answer", ticket: reply.ticket, approve: true } as const };
}

describe("按轮分区块操作", () => {
  it.each(["discard", "busy", "deny", "link"])("锁中授权后的耗时复核期间资格改变，拒绝发布 %s", async (reason) => {
    const v = await review();
    const storage = await openSecureStorage(path.join(temp, "private"), { dirs: [] });
    const original = storage.readTextFile;
    permit.mockClear();
    let changed = false;
    store = createTurnReviewStore({
      ...storage,
      async readTextFile(name) {
        const contents = await original(name);
        if (!changed && name.startsWith("checkpoints/") && permit.mock.calls.length === 2) {
          changed = true;
          if (reason === "discard") service.discard(1);
          if (reason === "busy") ports.current = async () => false;
          if (reason === "deny") permit.mockResolvedValue(false);
          if (reason === "link") await fs.link(path.join(root, "a"), path.join(root, "link"));
        }
        return contents;
      },
    });
    const reply = await command({ ...select(v, [0], [1]), action: "accept" });
    expect(changed).toBe(true);
    expect((await store.get(identity))!.version).toBe(v.version);
    expect(reply.state).toBe("error");
    expect(await storage.listDir("temp")).toEqual([]);
    expect(apply).not.toHaveBeenCalled();
  }, 30_000);

  it("已经安装的决定在回读时撤销窗口，不会误报过期", async () => {
    const v = await review();
    const storage = await openSecureStorage(path.join(temp, "private"), { dirs: [] });
    let changed = false;
    store = createTurnReviewStore({
      ...storage,
      async writeFileAtomic(...args) {
        const saved = await storage.writeFileAtomic(...args);
        if (args[0].startsWith("checkpoints/")) {
          service.discard(1);
          changed = true;
        }
        return saved;
      },
    });
    const result = await command({ ...select(v, [0]), action: "accept" });
    expect(changed).toBe(true);
    expect((await store.get(identity))!.files[0].hunkDecisions).toHaveLength(1);
    expect(result).toEqual({ state: "accepted" });
  }, 30_000);

  it("重新审查的临时文件落稳后读权限被收回，不替换已接受的清单", async () => {
    expect(await command({ ...select(await review(), [0]), action: "accept" })).toEqual({ state: "accepted" });
    const v = await review();
    const storage = await openSecureStorage(path.join(temp, "private"), { dirs: [] });
    let staged = false;
    store = createTurnReviewStore({
      ...storage,
      async writeFileAtomic(name, data, confirm) {
        return storage.writeFileAtomic(name, data, async () => {
          staged = (await storage.listDir("temp")).length === 1;
          permit.mockResolvedValue(false);
          await confirm?.();
        });
      },
    });
    expect(await command({ ...select(v, [0]), action: "reopen" })).toEqual(error("denied"));
    expect(staged).toBe(true);
    expect(await storage.listDir("temp")).toEqual([]);
    expect((await store.get(identity))!.version).toBe(v.version);
    expect((await store.get(identity))!.files[0].hunkDecisions?.[0].state).toBe("accepted");
    expect(apply).not.toHaveBeenCalled();
  }, 30_000);

  it("整文件接受仅更新审查，重新审查后所有旧引用和待答复的申请均失效", async () => {
    const original = await review();
    const selection = select(original, [], [0]);
    const { answer } = await prepare(select(original, [0]), 2);
    permit.mockClear();
    await put("manual");
    expect(await command({ action: "accept", ...selection })).toEqual({ state: "accepted" });
    const accepted = await review();
    expect(accepted.files[0]).toMatchObject({ status: "accepted", id: expect.any(String) });
    expect(accepted.files[0].hunks.every((hunk) => !hunk.id)).toBe(true);
    permit.mockResolvedValue(false);
    const denied = await review();
    expect(denied.files[0].status).toBe("accepted");
    expect(denied.files[0].id).toBeUndefined();
    expect(await command({ action: "reopen", ...select(accepted, [], [0]) })).toEqual(error("denied"));
    permit.mockResolvedValue(true);
    expect(await command(answer, 2)).toEqual(error("stale"));
    expect(await command({ action: "prepare", ...select(accepted, [], [0]) })).toEqual(error("stale"));
    expect(await command({ action: "reopen", ...select(accepted, [], [0]) })).toEqual({ state: "reopened" });
    const reopened = await review();
    expect(reopened.version).not.toBe(original.version);
    expect(reopened.files[0].status).toBe("conflict");
    expect(await command({ action: "accept", ...selection })).toEqual(error("stale"));
    expect(await command({ action: "accept", ...selection, version: reopened.version! })).toEqual(error("stale"));
    expect(permit.mock.calls.every(([, , phase]) => phase === "read")).toBe(true);
    expect(await read()).toBe("manual");
    expect(apply).not.toHaveBeenCalled();
  });

  it("按原始位置审批区块，混合整文件还原后重启，继续以投影为准核对和对照", async () => {
    const original = await review();
    const selection = select(original, [2, 0], [1]);
    const operation = prepare(selection);
    selection.fileIds.length = 0;
    selection.parts![0].hunkIds.splice(0, 2, original.files[0].hunks[1].id!);
    const { reply, answer } = await operation;
    expect(reply.files).toEqual([
      { path: "b", change: "modified" },
      { path: "a", change: "modified", hunks: [{ index: 1, line: 1 }, { index: 3, line: 5 }] },
    ]);
    expect(await command(answer)).toEqual({ state: "applied" });
    expect(await command(answer)).toEqual(error("stale"));
    expect(apply.mock.calls[0][0].files).toEqual([
      { path: "b", expectedHash: hash(after), restoreHash: hash(before) },
      { path: "a", expectedHash: hash(after), restoreHash: hash(partial) },
    ]);
    expect(await read()).toBe(partial);
    expect(await read("b")).toBe(before);
    const previous = await review();
    await restart();
    const active = await review();
    expect(active.files.map(({ status }) => status)).toEqual(["pending", "restored"]);
    expect(active.files[0].hunks.map(({ status }) => status)).toEqual(["restored", undefined, "restored"]);
    expect(active.files[0].hunks.map(({ id }) => !!id)).toEqual([false, true, false]);
    expect(active.files[0].hunks.map(({ ref }) => ref)).toEqual(original.files[0].hunks.map(({ ref }) => ref));
    expect(await command({ action: "prepare", ...select(previous, [1]) })).toEqual(error("stale"));
    expect(await command({ action: "accept", ...select(active, [], [0]) })).toEqual(error("stale"));
    expect(await command({ action: "prepare", ...select(active, [], [0]) })).toEqual(error("stale"));
    const compare = { action: "compare", ...query, version: active.version!, fileId: active.files[0].id! } as const;
    expect(await command(compare)).toEqual(error("stale"));
    await put(partial.replace("桥", "手改"));
    expect((await review()).files[0]).toMatchObject({ status: "conflict", comparable: true });
    expect(await command(compare)).toMatchObject({
      state: "comparison", partial: true, hunks: [{ before: "桥\n", after: "手改\n" }],
    });
    expect(await command({ action: "prepare", ...select(active, [1]) })).toEqual(error("conflict"));
    expect(await command({ action: "accept", ...select(active, [1]) })).toEqual({ state: "accepted" });
    const mixed = await review();
    expect(mixed.files[0].hunks.map(({ status }) => status)).toEqual(["restored", "accepted", "restored"]);
    expect(await command({ action: "reopen", ...select(mixed, [], [0]) })).toEqual(error("stale"));
    expect(await command({ action: "reopen", ...select(mixed, [1]) })).toEqual({ state: "reopened" });
    expect(await read()).toBe(partial.replace("桥", "手改"));
    await put(partial);
    const last = await prepare(select(await review(), [1]));
    expect(await command(last.answer)).toEqual({ state: "applied" });
    expect(apply.mock.calls[1][0].files).toEqual([{ path: "a", expectedHash: hash(partial), restoreHash: hash(before) }]);
    expect(await read()).toBe(before);
    const complete = await review();
    expect(complete.version).toBeUndefined();
    expect(complete.files[0].status).toBe("restored");
    expect(complete.files[0].hunks.every((hunk) => hunk.status === "restored" && !hunk.id)).toBe(true);
  });

  it("区块全接受后可逐项重新审查，也可整文件重新审查，部分处理时禁止整选绕过", async () => {
    expect(await command({ action: "accept", ...select(await review(), [0, 1, 2], [1]) })).toEqual({ state: "accepted" });
    const all = await review();
    expect(all.files.map(({ status }) => status)).toEqual(["accepted", "accepted"]);
    expect(all.files[0].hunks.every(({ id, status }) => id && status === "accepted")).toBe(true);
    expect(all.files[1].hunks.every(({ id }) => !id)).toBe(true);
    expect(await command({ action: "reopen", ...select(all, [1]) })).toEqual({ state: "reopened" });
    const some = await review();
    expect(some.files[0].status).toBe("pending");
    expect(await command({ action: "reopen", ...select(some, [], [0]) })).toEqual(error("stale"));
    expect(await command({ action: "accept", ...select(some, [0]) })).toEqual(error("stale"));
    expect(await command({ action: "prepare", ...select(some, [2]) })).toEqual(error("stale"));
    expect(await command({ action: "reopen", ...select(some, [1]) })).toEqual(error("stale"));
    expect((await review(true)).files[0].id).toBeUndefined();
    expect(await command({ action: "accept", ...select(some, [1]) })).toEqual({ state: "accepted" });
    expect(await command({ action: "reopen", ...select(await review(), [], [0, 1]) })).toEqual({ state: "reopened" });
    expect((await review()).files.every((file) => file.hunks.every(({ id, status }) => id && !status))).toBe(true);
    expect(apply).not.toHaveBeenCalled();
  });

  it("拒绝原始区块引用、跨文件引用、重复、冲突选择、稀疏数组和越界附加字段", async () => {
    const view = await review();
    const [one, two] = view.files;
    expect(one.hunks).toHaveLength(3);
    expect(one.hunks[0].id).toEqual(expect.any(String));
    expect(one.hunks[0].id).not.toBe(one.hunks[0].ref);
    const selection = select(view, [0]);
    const [part] = selection.parts!;
    const decide = vi.spyOn(store, "decide");
    for (const parts of [
      null, [], [null], [part, part], [{ ...part, path: "a" }], [{ ...part, refs: [one.hunks[0].ref] }],
      ...[[], [one.hunks[0].ref], [one.id], [two.hunks[0].id], [part.hunkIds[0], part.hunkIds[0]],
        new Array(1), Object.assign([...part.hunkIds], { path: "a" })].map((hunkIds) => [{ ...part, hunkIds }]),
    ]) {
      expect(await command({ action: "accept", ...selection, parts } as TurnReviewCommand)).toEqual(error("stale"));
    }
    expect(await command({ action: "accept", ...select(view, [0], [0]) })).toEqual(error("stale"));
    expect(await command({ action: "accept", ...selection, messageId: "other" })).toEqual(error("stale"));
    expect(decide).not.toHaveBeenCalled();
    expect(apply).not.toHaveBeenCalled();
  });

  it("只读授权在持久化锁内复核，撤回和范围变动均保留原审查状态", async () => {
    const view = await review();
    const request = { action: "accept", ...select(view, [0], [1]) } as const;
    permit.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    expect(await command(request)).toEqual(error("denied"));
    permit.mockResolvedValueOnce(true).mockImplementationOnce(async () => { service.discard(1); return true; });
    expect(await command(request)).toEqual(error("stale"));
    await fs.rename(path.join(root, "a"), path.join(root, "other"));
    await fs.mkdir(path.join(root, "a"));
    expect(await command(request)).toEqual(error("unavailable"));
    expect((await store.get(identity))!.version).toBe(view.version);
    expect(apply).not.toHaveBeenCalled();
  });

  it("签发后目标变为硬链接时不读工作区正文，也不能接受或重新审查", async () => {
    const initial = await review();
    const intent = { action: "accept", ...select(initial, [0]) } as const;
    const name = path.join(root, "a");
    const link = path.join(root, "also-a");
    await fs.link(name, link);
    const open = vi.spyOn(fs, "open");
    const direct = vi.spyOn(fs, "readFile");
    expect(await command(intent)).toEqual(error("unavailable"));
    await fs.unlink(link);
    expect(await command({ action: "accept", ...select(initial, [], [0]) })).toEqual({ state: "accepted" });
    const accepted = await review();
    await fs.link(name, link);
    const blocked = await review();
    expect(blocked.files[0].status).toBe("accepted");
    expect(blocked.files[0].id).toBeUndefined();
    expect(await command({ action: "reopen", ...select(accepted, [], [0]) })).toEqual(error("unavailable"));
    expect(open.mock.calls.some(([target]) => target === name)).toBe(false);
    expect(direct.mock.calls.some(([target]) => target === name)).toBe(false);
    expect(apply).not.toHaveBeenCalled();
  });

  it("审批后只手改同文件的未选区块，也拒绝整组写入并保留这次编辑", async () => {
    const initial = await review();
    const selection = select(initial, [0], [1]);
    const { answer } = await prepare(selection);
    const changed = after.replace("当前", "手改");
    await put(changed);
    expect(await command(answer)).toEqual(error("conflict"));
    expect(await read()).toBe(changed);
    expect(await read("b")).toBe(after);
    expect(apply).not.toHaveBeenCalled();
    expect((await review()).version).toBe(initial.version);
  });

  it("未获锁内授权不得声称已接受，写入器也不能偷换整文件目标哈希", async () => {
    const selection = select(await review(), [1]);
    vi.spyOn(store, "decide").mockResolvedValueOnce("accepted");
    expect(await command({ action: "accept", ...selection })).toEqual(error("failed"));
    const { answer } = await prepare(selection);
    const restore = store.restore;
    vi.spyOn(store, "restore").mockImplementationOnce((input) => restore({
      ...input,
      apply: (baseline) => {
        if (baseline.mode !== "baseline") throw new Error("Invalid mode");
        return input.apply({ ...baseline, files: baseline.files.map((file) => ({ ...file, restoreHash: hash(before) })) });
      },
    }));
    expect((await command(answer)).state).toBe("error");
    expect(apply).not.toHaveBeenCalled();
    expect(await read()).toBe(after);
  });
});

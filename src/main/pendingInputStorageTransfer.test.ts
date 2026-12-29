import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { copyPendingInputStore as move, createPendingInputStore, type PendingInputDraft, type PendingInputStore } from "./pendingInputStore";
import { manifestName } from "./pendingInputStorageFormat";

let dir: string, from: string, to: string;
let a: PendingInputStore, b: PendingInputStore;
const id = "sess_transfer";
const draft = (sessionId = id): PendingInputDraft => ({
  sessionId, sessionCreatedAt: 100, workspaceRoot: dir, workspaceId: "a".repeat(64),
  routeId: "main", taskId: "", turnId: "msg_" + randomUUID(), kind: "queue", text: "private message", attachments: [],
});
const file = (root: string) => path.join(root, "pending-inputs", manifestName(id));

beforeEach(async () => {
  dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "pending-transfer-")));
  from = path.join(dir, "a");
  to = path.join(dir, "b");
  a = createPendingInputStore(from);
  b = createPendingInputStore(to);
});
afterEach(async () => {
  vi.restoreAllMocks();
  await fs.rm(dir, { recursive: true, force: true, maxRetries: 3 });
});

describe("跨根移交待投递资格", () => {
  it("没有旧清单也提交一次，不额外建立目录", async () => {
    const commit = vi.fn();
    await move(from, to, commit);
    expect(commit).toHaveBeenCalledOnce();
    expect(await fs.readdir(dir)).toEqual([]);
  });

  it("迁移后仅一个根可以投递，重复迁移、显式迁回及目标独有会话互不干扰", async () => {
    const item = await a.put(draft());
    const other = await b.put(draft("sess_unique"));
    await move(from, to);
    const [retired] = await a.list(id);
    expect(retired).toMatchObject({ id: item.id, order: item.order, text: item.text, state: "expired" });
    expect(retired!.version).not.toBe(item.version);
    expect(await a.claim(item, "msg_old")).toBeNull();
    expect(await a.claim(retired!, "msg_displayed")).toBeNull();
    expect(await b.list(id)).toEqual([item]);
    await move(from, to);
    expect(await b.list(id)).toEqual([item]);
    expect(await b.list(other.sessionId)).toEqual([other]);
    const next = await b.put(draft());
    await move(to, from);
    expect(await a.list(id)).toEqual([item, next]);
    expect(await b.claim(item, "msg_old")).toBeNull();
    expect(await b.claim(next, "msg_old")).toBeNull();
    expect(await a.claim(item, "msg_new")).toMatchObject({ state: "claimed" });
  });

  it("目标已认领或丢弃后离线，回落旧根仅可移除过期项，仍可接收新输入", async () => {
    const first = await a.put(draft());
    const second = await a.put(draft());
    await move(from, to);
    expect(await b.claim(first, "msg_done")).toMatchObject({ state: "claimed" });
    await b.remove(second);
    await fs.rename(to, path.join(dir, "offline"));
    const restart = createPendingInputStore(from);
    const rows = await restart.list(id);
    expect(rows.map((item) => item.state)).toEqual(["expired", "expired"]);
    expect(await restart.claim(first, "msg_again")).toBeNull();
    expect(await restart.claim(second, "msg_again")).toBeNull();
    expect(await restart.remove(first)).toBe(false);
    expect(await restart.remove(rows[0]!)).toBe(true);
    const fresh = await restart.put(draft());
    expect(await restart.claim(fresh, "msg_new")).toMatchObject({ state: "claimed" });
  });

  it("失去资格的副本连同新输入迁至第三根再迁回，不授予旧输入投递资格", async () => {
    const first = await a.put(draft());
    await move(from, to);
    const next = await a.put(draft());
    const third = path.join(dir, "c");
    const c = createPendingInputStore(third);
    await move(from, third);
    expect((await c.list(id)).map((item) => item.state)).toEqual(["expired", "waiting"]);
    expect(await c.claim(first, "msg_duplicate")).toBeNull();
    expect(await a.claim(next, "msg_duplicate")).toBeNull();
    await move(third, from);
    expect((await a.list(id)).map((item) => item.state)).toEqual(["expired", "waiting"]);
    expect(await a.claim(first, "msg_old")).toBeNull();
    expect(await b.claim(first, "msg_first")).toMatchObject({ state: "claimed" });
    expect(await a.claim(next, "msg_next")).toMatchObject({ state: "claimed" });
  });

  it("每次原子发布后的断电现场至多一端有资格，指针在新根可用后提交", async () => {
    const first = await a.put(draft());
    const states: [boolean, boolean][] = [];
    const active = (root: string) => {
      try {
        const raw = JSON.parse(readFileSync(file(root), "utf8"));
        return raw.records[0].state === "waiting" && !(raw.retiredThrough >= first.order);
      } catch { return false; }
    };
    const snapshot = () => states.push([active(from), active(to)]);
    const rename = fs.rename;
    vi.spyOn(fs, "rename").mockImplementation(async (source, target) => {
      await rename(source, target);
      if (target === file(from) || target === file(to)) snapshot();
    });
    const commit = vi.fn(snapshot);
    await move(from, to, commit);
    expect(commit).toHaveBeenCalledOnce();
    expect(states).toEqual([[false, false], [false, true], [false, true]]);
  });

  it("目标发布或指针失败时恢复源，撤回本次写入，后续允许再次移交", async () => {
    const first = await a.put(draft());
    const commit = vi.fn();
    const rename = fs.rename;
    const failure = vi.spyOn(fs, "rename").mockImplementation(async (source, target) => {
      if (target === file(to)) throw new Error("write failed");
      await rename(source, target);
    });
    await expect(move(from, to, commit)).rejects.toThrow();
    failure.mockRestore();
    expect(commit).not.toHaveBeenCalled();
    expect(await a.list(id)).toEqual([first]);
    expect(await b.list(id)).toEqual([]);
    const other = await b.put(draft("sess_other"));
    await expect(move(from, to, () => { throw new Error(first.text); })).rejects.toThrow(/^Pending input unavailable$/);
    expect(await a.list(id)).toEqual([first]);
    expect(await b.list(id)).toEqual([]);
    expect(await b.list(other.sessionId)).toEqual([other]);
    await move(from, to, commit);
    await expect(move(to, from, () => { throw new Error("not switched"); })).rejects.toThrow();
    expect(await b.list(id)).toEqual([first]);
    expect(await a.claim(first, "msg_old")).toBeNull();
    await move(to, from, commit);
    expect(await a.list(id)).toEqual([first]);
    expect(commit).toHaveBeenCalledTimes(2);
    expect(await fs.readdir(path.join(from, "pending-inputs", "temp"))).toEqual([]);
    expect(await fs.readdir(path.join(to, "pending-inputs", "temp"))).toEqual([]);
  });

  it("撤销个别目标受阻时该项保留单端资格，其他来源仍能复原", async () => {
    const first = await a.put(draft());
    const second = await a.put(draft("sess_second"));
    const remove = fs.rm;
    const failure = vi.spyOn(fs, "rm").mockImplementation(async (name, options) => {
      if (name === file(to)) throw new Error("unavailable");
      await remove(name, options);
    });
    await expect(move(from, to, () => { throw new Error("not switched"); })).rejects.toThrow();
    failure.mockRestore();
    expect(await a.claim(first, "msg_duplicate")).toBeNull();
    expect(await b.list(id)).toEqual([first]);
    expect(await a.list(second.sessionId)).toEqual([second]);
    expect(await b.list(second.sessionId)).toEqual([]);
    await move(from, to);
    expect(await a.claim(second, "msg_duplicate")).toBeNull();
    expect(await b.list(id)).toEqual([first]);
    expect(await b.list(second.sessionId)).toEqual([second]);
  });

  it("提交指针期间同时到达的认领在两根释放后按新的资格执行", async () => {
    const item = await a.put(draft());
    const requests: Array<ReturnType<PendingInputStore["claim"]>> = [];
    await move(from, to, () => {
      requests.push(a.claim(item, "msg_old"), b.claim(item, "msg_new"));
    });
    expect(await Promise.all(requests)).toMatchObject([null, { state: "claimed", targetTurnId: "msg_new" }]);
  });
});

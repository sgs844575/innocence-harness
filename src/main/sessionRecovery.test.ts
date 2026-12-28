import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { encodeSessionMeta, encodeTurnV2 } from "@innocenceharness/harness-electron";
import { selectAutoArchiveCandidates } from "./autoArchive";
import {
  appendMessage, createSession, deleteAfterDispose, forkSession, getSessionTranscriptPath, initSessionStore,
  listMessages, listSessions, listSessionsForAutoArchive, renameSession, requireSessionHistory, truncateMessagesFrom,
} from "./sessions";

let root: string;
let file: string;
let id: string;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "session-reconcile-"));
  initSessionStore(root);
  id = createSession({ title: "old", workspaceRoot: "workspace" }).id;
  file = getSessionTranscriptPath(id)!;
});
afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(root, { recursive: true, force: true });
});

describe("会话转录与索引恢复", () => {
  it("删除等待运行时收尾时禁止新写入，清理失败后仍能重试且不影响其他会话", async () => {
    const other = createSession();
    let fail!: (reason: Error) => void;
    const pending = new Promise<void>((_, reject) => { fail = reject; });
    const deletion = deleteAfterDispose(id, () => pending);
    const row = { id: "m", role: "user" as const, parts: [], createdAt: Date.now() };
    expect(() => appendMessage(id, row)).toThrow();
    expect(() => requireSessionHistory(id)).toThrow();
    expect(() => truncateMessagesFrom(id, "m")).toThrow();
    await expect(forkSession(id)).rejects.toThrow();
    await expect(deleteAfterDispose(id, async () => {})).rejects.toThrow();
    appendMessage(other.id, row);
    fail(new Error("release failed"));
    await expect(deletion).rejects.toThrow();
    expect(listMessages(id)).toEqual([]);
    expect(listMessages(other.id)).toEqual([row]);
    await deleteAfterDispose(id, async () => {});
    expect(() => appendMessage(id, row)).toThrow();
    expect(listSessions().map((s) => s.id)).toEqual([other.id]);
  });

  it("索引被占用期间改名，长会话重启后以最新有效行校正索引，不回写旧标题", () => {
    fs.appendFileSync(file, encodeTurnV2("long", new Date().toISOString(), [
      { role: "user", parts: [{ type: "text", text: "x".repeat(150_000) }] },
    ]));
    const rename = fs.renameSync;
    const lock = vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
      if (to === path.join(root, "sessions.json")) throw new Error("busy");
      return rename(from, to);
    });
    expect(renameSession(id, "new title").title).toBe("new title");
    lock.mockRestore();
    const bytes = fs.readFileSync(file);
    initSessionStore(root);
    expect(listSessions()[0]).toMatchObject({ title: "new title", workspaceRoot: "workspace" });
    expect(listMessages(id)).toHaveLength(1);
    expect(fs.readFileSync(file)).toEqual(bytes);
    expect(JSON.parse(fs.readFileSync(path.join(root, "sessions.json"), "utf8"))[0].title).toBe("new title");
  });

  it("主文件不能追加时，显式改名失败，旧文件与索引不变", () => {
    const old = fs.readFileSync(file);
    const index = fs.readFileSync(path.join(root, "sessions.json"));
    const locked = vi.spyOn(fs, "appendFileSync").mockImplementation(() => { throw new Error("busy"); });
    expect(() => renameSession(id, "new")).toThrow();
    locked.mockRestore();
    expect(listSessions()[0]?.title).toBe("old");
    expect(fs.readFileSync(file)).toEqual(old);
    expect(fs.readFileSync(path.join(root, "sessions.json"))).toEqual(index);
  });

  it("正常改名不产生空行，损坏的尾行与本次改名分开", () => {
    renameSession(id, "second");
    expect(fs.readFileSync(file, "utf8").trimEnd().split("\n")).toHaveLength(2);
    fs.appendFileSync(file, '{"type":"turn-v2","messages":[');
    renameSession(id, "third");
    fs.unlinkSync(path.join(root, "sessions.json"));
    initSessionStore(root);
    expect(listSessions()[0]?.title).toBe("third");
  });

  it("未变更文件不重复扫描，追加后即使修改时间相同也重新核验元数据", () => {
    initSessionStore(root);
    const stat = fs.statSync(file);
    const open = vi.spyOn(fs, "openSync");
    initSessionStore(root);
    expect(open.mock.calls.some(([target]) => target === file)).toBe(false);
    fs.appendFileSync(file, encodeSessionMeta({ id, title: "later", createdAt: 1234 }, new Date().toISOString()));
    fs.utimesSync(file, stat.atime, stat.mtime);
    initSessionStore(root);
    expect(listSessions()[0]?.title).toBe("later");
    expect(listSessions()[0]).not.toHaveProperty("verified");
  });

  it.each([6, 250000])("索引缺失时恢复 %i 字符轮次的活动时间，忽略不完整尾行和复制时改变的修改时间", (length) => {
    const now = Date.now();
    const createdAt = now - 90 * 86400000;
    const at = now - 12000;
    fs.writeFileSync(file,
      encodeSessionMeta({ id, title: "current", createdAt }, new Date(createdAt).toISOString())
      + encodeTurnV2("recent", new Date(at).toISOString(), [{ role: "user", parts: [{ type: "text", text: "x".repeat(length) }] }])
      + '{"type":"turn-v2","at":"2100-10-10T00:00:00Z","messages":[',
      "utf8");
    fs.utimesSync(file, new Date(createdAt), new Date(createdAt));
    fs.unlinkSync(path.join(root, "sessions.json"));
    initSessionStore(root);
    expect(listSessions()[0]).toMatchObject({ createdAt, updatedAt: at });
    expect(selectAutoArchiveCandidates(listSessions(), { archived: {}, pinned: {} }, now, 7)).toEqual([]);
  });

  it("复制旧上下文创建的分叉，恢复活动时间不会早于创建时间", () => {
    const now = Date.now();
    const earlier = now - 90 * 86400000;
    fs.writeFileSync(file, encodeSessionMeta({
      id, createdAt: now, title: "fork", forkedFrom: { sessionId: "parent" },
    }, new Date(now).toISOString()) + encodeTurnV2("old", new Date(earlier).toISOString(), [
      { role: "user", parts: [{ type: "text", text: "question" }] },
    ]), "utf8");
    fs.unlinkSync(path.join(root, "sessions.json"));
    initSessionStore(root);
    expect(listSessions()[0]?.updatedAt).toBe(now);
  });

  it("启动时不能访问的转录在解锁后再读取最新标题", () => {
    fs.appendFileSync(file, encodeSessionMeta({
      id, title: "recovered", createdAt: 42, workspaceRoot: "updated",
    }, new Date().toISOString()));
    const open = fs.openSync;
    const lock = vi.spyOn(fs, "openSync").mockImplementation((target, flags, mode) => {
      if (target === file) throw Object.assign(new Error("busy"), { code: "EBUSY" });
      return open(target, flags, mode);
    });
    const notify = vi.fn();
    initSessionStore(root, notify);
    expect(listSessions()[0]?.title).toBe("old");
    expect(listSessionsForAutoArchive()).toEqual([]);
    lock.mockRestore();
    listMessages(id);
    expect(listSessions()[0]).toMatchObject({ title: "recovered", workspaceRoot: "updated" });
    expect(listSessionsForAutoArchive()).toHaveLength(1);
    expect(notify).toHaveBeenCalledOnce();
  });
});

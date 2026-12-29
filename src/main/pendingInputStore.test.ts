import { createHash, randomUUID } from "node:crypto";
import { writeFileSync } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { copyPendingInputStore, createPendingInputStore, type PendingInputDraft, type PendingInputStore } from "./pendingInputStore";
import { encode, makeRecord } from "./pendingInputStorageFormat";

let root: string;
let store: PendingInputStore;
const source = { key: "sha256:" + "b".repeat(64), mediaType: "application/pdf", byteLength: 12 };
const content = { key: "sha256:" + "c".repeat(64), mediaType: "text/plain", byteLength: 2, estimatedTokens: 1 };

function draft(sessionId: string, patch: Partial<PendingInputDraft> = {}): PendingInputDraft {
  return {
    sessionId, sessionCreatedAt: 100, workspaceRoot: root, workspaceId: "a".repeat(64),
    routeId: "main", taskId: "", turnId: "msg_" + randomUUID(), kind: "queue", text: "private message",
    attachments: [{
      type: "attachment", name: "file.pdf", source: { ...source },
      representations: [{ kind: "text", content: { ...content }, page: 1 }],
    }], ...patch,
  };
}

const folder = () => path.join(root, "pending-inputs");
const manifest = (id: string) => path.join(folder(), createHash("sha256").update(id).digest("hex") + ".json");

beforeAll(async () => {
  root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "pending-input-")));
  store = createPendingInputStore(root);
});

afterEach(() => vi.restoreAllMocks());
afterAll(async () => {
  await fs.rm(root, { recursive: true, force: true, maxRetries: 3 });
});

describe("私有输入清单", () => {
  it("无记录时惰性读取、删除与复制不留下目录", async () => {
    const empty = path.join(root, "legacy");
    const target = path.join(root, "untouched");
    const legacy = createPendingInputStore(empty);
    expect(legacy.drop("sess_missing")).toBeUndefined();
    expect(await legacy.list("sess_missing")).toEqual([]);
    expect(await legacy.attachmentKeys()).toEqual(new Set());
    await legacy.expire("sess_missing");
    await copyPendingInputStore(empty, target);
    await expect(fs.stat(empty)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(fs.stat(target)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("复制请求参数，跨实例按接收顺序保留同文不同项和任务来源", async () => {
    const id = "sess_copy";
    const a = draft(id, { kind: "steer", routeId: "r.1", taskId: "task_1", workspaceId: "" });
    const original = structuredClone(a);
    const first = store.put(a);
    a.text = "new text";
    a.attachments[0]!.source.key = "changed";
    a.attachments.length = 0;
    a.sessionId = "sess_other";
    const peer = createPendingInputStore(root);
    const second = peer.put(draft(id));
    await peer.settled(id);
    const records = await Promise.all([first, second]);
    expect(records[0]).toMatchObject({ ...original, state: "waiting" });
    expect(records[0].order).toBeLessThan(records[1].order);
    expect(records[0].id).not.toEqual(records[1].id);
    expect(await peer.list(id)).toEqual(records);
    expect(await peer.list(a.sessionId)).toEqual([]);
    await expect(peer.put(draft(id, { sessionCreatedAt: 101 }))).rejects.toThrow();
    await expect(peer.put(original)).rejects.toThrow();
    expect((await fs.readdir(folder())).filter((name) => name.includes("sess_"))).toEqual([]);
    if (process.platform !== "win32") {
      expect((await fs.stat(folder())).mode & 0o777).toBe(0o700);
      expect((await fs.stat(manifest(id))).mode & 0o777).toBe(0o600);
    }
    await peer.drop(id);
  });

  it("同一版本只能成功认领一次，重启后不能重放，只有最新引用可以提交移除", async () => {
    const id = "sess_claim";
    const first = await store.put(draft(id));
    const peer = createPendingInputStore(root);
    const ref = { ...first };
    const claimed = store.claim(ref, "msg_first");
    ref.sessionId = "sess_bad";
    ref.version = "0".repeat(64);
    ref.id = "bad";
    const outcomes = await Promise.all([claimed, peer.claim(first, "msg_second")]);
    expect(outcomes[0]).toMatchObject({ id: first.id, state: "claimed", targetTurnId: "msg_first" });
    expect(outcomes[0]!.version).not.toBe(first.version);
    expect(outcomes[1]).toBeNull();
    const latest = outcomes[0]!;
    expect(await peer.claim(latest, "msg_other")).toBeNull();
    expect(await store.remove(first)).toBe(false);
    expect(await store.remove({ ...latest, sessionId: "sess_missing" })).toBe(false);
    await store.expire(id);
    expect(await createPendingInputStore(root).list(id)).toEqual([latest]);
    expect(await store.attachmentKeys()).toEqual(new Set([source.key, content.key]));
    expect(await peer.remove(latest)).toBe(true);
    expect(await peer.remove(latest)).toBe(false);
    expect(await store.attachmentKeys()).toEqual(new Set());
    expect((await store.put(draft(id))).order).toBeGreaterThan(latest.order);
    await store.drop(id);
  });

  it("临近发布撤销保留原稿，过期使旧引用失效，最终删除仅留下空清单", async () => {
    const id = "sess_expire";
    const input = await store.put(draft(id));
    const current = vi.fn(() => false);
    expect(await store.claim(input, "msg_run", current)).toBeNull();
    expect(current).toHaveBeenCalled();
    expect(await store.list(id)).toEqual([input]);
    await store.expire(id);
    const [expired] = await store.list(id);
    expect(expired!.state).toBe("expired");
    expect(expired!.version).not.toBe(input.version);
    expect(await store.claim(expired!, "msg_next")).toBeNull();
    expect(await store.remove(input)).toBe(false);
    expect(await store.attachmentKeys()).toEqual(new Set([source.key, content.key]));
    await Promise.all([store.drop(id), store.drop(id)]);
    expect(await store.list(id)).toEqual([]);
    const raw = await fs.readFile(manifest(id), "utf8");
    expect(raw).not.toContain(input.text);
    expect(raw).not.toContain(source.key);
    expect(await store.attachmentKeys()).toEqual(new Set());
  });

  it("删除与另一个实例进行中的首次接收互斥，结算后没有迟到的写入", async () => {
    const id = "sess_drop";
    const peer = createPendingInputStore(root);
    const saved = store.put(draft(id));
    expect(peer.drop("sess_missing")).toBeUndefined();
    const dropped = peer.drop(id);
    expect(dropped).toBeInstanceOf(Promise);
    await store.settled();
    await Promise.all([saved, dropped]);
    expect(await peer.list(id)).toEqual([]);
  });

  it("拒绝非法归属、路径、额外载荷、损坏的附件、过量及超限正文", async () => {
    const id = "sess_shape";
    const part = draft(id).attachments[0]!;
    const badInputs = [
      draft("../bad"), draft(id, { workspaceId: "other" }), draft(id, { workspaceRoot: "../bad" }),
      draft(id, { taskId: "a/b" }), draft(id, { turnId: "__/bad" }), draft(id, { routeId: "." }),
      draft(id, { text: "", attachments: [] }), draft(id, { text: "超".repeat(90_000) }),
      draft(id, { text: "x" + "\u0001".repeat(100_000) }),
      draft(id, { attachments: Array(11).fill(part) }), { ...draft(id), approval: true },
      draft(id, { attachments: [{ ...part, source: { ...source, key: "bad" } }] }),
      draft(id, { attachments: [{ ...part, source: { ...source, byteLength: 1.1 } }] }),
      { ...draft(id), attachments: [{ ...part, bytes: "private message" }] },
      { ...draft(id), attachments: [{ ...part, type: "text" }] },
      { ...draft(id), attachments: [{ ...part, representations: [{ kind: "image", content, page: -1 }] }] },
    ];
    for (const item of badInputs) {
      await expect(store.put(item as PendingInputDraft)).rejects.toThrow(/^Pending input unavailable$/);
    }
    expect(await store.list(id)).toEqual([]);
    const only = await store.put(draft(id, { text: "", workspaceRoot: "", workspaceId: "" }));
    expect(await store.list(id)).toEqual([only]);
    await store.drop(id);
  });

  it("达到数量上限拒绝接收，不静默淘汰，移除一项恢复容量", async () => {
    const id = "sess_full";
    const first = await store.put(draft(id, { attachments: [] }));
    const records = [first, ...Array.from({ length: 98 }, (_, i) => makeRecord({
      ...first, id: randomUUID(), turnId: "msg_" + i, order: i + 2,
    }))];
    await fs.writeFile(manifest(id), encode({
      sessionId: id, sessionCreatedAt: first.sessionCreatedAt, revision: 99, lastOrder: 99, records,
    }));
    const accepted = [...records, await store.put(draft(id))];
    await expect(store.put(draft(id))).rejects.toThrow();
    expect(await store.list(id)).toEqual(accepted);
    expect(await store.remove(accepted[0]!)).toBe(true);
    expect((await store.put(draft(id))).order).toBeGreaterThan(accepted[99]!.order);
    await store.drop(id);
  });

  it("清单按编码后字节限制，满载后仍能认领、过期和清除", async () => {
    const id = "sess_large";
    const input = () => draft(id, { text: "x".repeat(256 * 1024), attachments: [] });
    for (let i = 0; i < 15; i++) await store.put(input());
    await expect(store.put(input())).rejects.toThrow();
    const waiting = await store.list(id);
    expect(waiting).toHaveLength(15);
    expect(await store.claim(waiting[0]!, "t".repeat(128))).toMatchObject({ state: "claimed" });
    await store.expire(id);
    await store.drop(id);
  });

  it("校验归属、版本、格式、重复键和字节上限，异常阻断回收与写入且不回显", async () => {
    const id = "sess_corrupt";
    const valid = await store.put(draft(id));
    const file = manifest(id);
    const raw = await fs.readFile(file, "utf8");
    const other = manifest("sess_foreign");
    await fs.copyFile(file, other);
    await expect(store.list("sess_foreign")).rejects.toThrow();
    await expect(store.drop("sess_foreign")).rejects.toThrow();
    await fs.unlink(other);
    for (const changed of [
      "private message{", raw + "\n", raw.replace("{", '{"schema":1,'), raw.replace("{", '{"id":"bad",'),
      raw.replace(valid.version, "f".repeat(64)), raw.replace(valid.text, "changed"),
      raw.replace("waiting", "claimed"), "x".repeat(4 * 1024 * 1024 + 1),
    ]) {
      await fs.writeFile(file, changed);
      await expect(store.attachmentKeys()).rejects.toThrow(/^Pending input unavailable$/);
      await expect(store.claim(valid, "msg_no")).rejects.toThrow();
      await expect(store.list(id)).rejects.toThrow();
      expect((await fs.stat(file)).size).toBe(Buffer.byteLength(changed));
    }
    await fs.writeFile(file, raw);
    await store.drop(id);
  });

  it("拒绝父目录联接和清单硬链接，不影响原件", async () => {
    const external = path.join(root, "external");
    const linked = path.join(root, "linked");
    await fs.mkdir(external);
    await fs.mkdir(linked);
    await fs.symlink(external, path.join(linked, "pending-inputs"), "junction");
    const unsafe = createPendingInputStore(linked);
    await expect(unsafe.put(draft("sess_link"))).rejects.toThrow();
    await expect(unsafe.attachmentKeys()).rejects.toThrow();
    expect(await fs.readdir(external)).toEqual([]);
    const id = "sess_hard";
    const record = await store.put(draft(id));
    const alias = path.join(external, "copy");
    await fs.link(manifest(id), alias);
    await expect(store.claim(record, "msg_hard")).rejects.toThrow();
    await expect(store.attachmentKeys()).rejects.toThrow();
    await fs.unlink(alias);
    expect(await store.list(id)).toEqual([record]);
    await store.drop(id);
  });

  it("临时文件落稳后仍须核对资格，异常回执不得使已发布的认领再次可用", async () => {
    const id = "sess_publish";
    const first = await store.put(draft(id));
    const file = manifest(id);
    const open = fs.open;
    let active = true;
    const opened = vi.spyOn(fs, "open").mockImplementation(async (name, flags, mode) => {
      const handle = await open(name, flags, mode);
      if (path.dirname(String(name)) === path.join(folder(), "temp")) active = false;
      return handle;
    });
    expect(await store.claim(first, "msg_old", () => active)).toBeNull();
    opened.mockRestore();
    expect(active).toBe(false);
    expect(await store.list(id)).toEqual([first]);
    const rename = fs.rename;
    const published = vi.spyOn(fs, "rename").mockImplementation(async (from, to) => {
      await rename(from, to);
      if (to === file) throw new Error(first.text);
    });
    expect(await store.claim(first, "msg_once")).toMatchObject({ state: "claimed", targetTurnId: "msg_once" });
    expect(published).toHaveBeenCalledTimes(1);
    published.mockRestore();
    const peer = createPendingInputStore(root);
    expect(await peer.claim(first, "msg_again")).toBeNull();
    expect(await peer.list(id)).toMatchObject([{ state: "claimed", targetTurnId: "msg_once" }]);
    await store.drop(id);
  });

  it("释放锁失败不否定已核实的接收、认领和移除，后续仅清理本次令牌", async () => {
    const id = "sess_lease";
    const rm = fs.rm;
    const block = () => vi.spyOn(fs, "rm").mockImplementation(async (file, options) => {
      if (String(file).endsWith(".lock")) throw new Error("busy");
      return rm(file, options);
    });
    const a = block();
    const received = await store.put(draft(id));
    a.mockRestore();
    const peer = createPendingInputStore(root);
    expect(await peer.list(id)).toEqual([received]);
    const b = block();
    const claimed = await peer.claim(received, "msg_lease");
    b.mockRestore();
    expect(await store.claim(received, "msg_again")).toBeNull();
    const c = block();
    expect(await store.remove(claimed!)).toBe(true);
    c.mockRestore();
    expect(await peer.list(id)).toEqual([]);
  });

  it("重启可安全回收失效进程租约和残留的私有临时文件，不经链接清理", async () => {
    const id = "sess_restart";
    const original = await store.put(draft(id));
    const lock = path.join(folder(), "locks", createHash("sha256").update("pending-inputs").digest("hex") + ".lock");
    await fs.writeFile(lock, JSON.stringify({
      pid: 2147483647, processStartId: "gone", taskId: "pending-inputs", routeId: null, leaseToken: randomUUID(),
    }));
    const file = path.join(folder(), "temp", randomUUID() + ".tmp");
    await fs.writeFile(file, "private message");
    const restarted = createPendingInputStore(root);
    expect(await restarted.list(id)).toEqual([original]);
    await expect(fs.lstat(file)).rejects.toMatchObject({ code: "ENOENT" });
    await fs.link(manifest(id), file);
    await expect(restarted.list(id)).rejects.toThrow();
    expect((await fs.lstat(file)).nlink).toBe(2);
    await fs.unlink(file);
    expect(await restarted.list(id)).toEqual([original]);
    await restarted.drop(id);
  });

  it("发布锁已建立而临时副本尚未移除时，保护活跃进程并在其退出后恢复", async () => {
    const dir = path.join(root, "interrupted");
    const id = "sess_interrupted";
    const local = createPendingInputStore(dir);
    const original = await local.put(draft(id));
    const locks = path.join(dir, "pending-inputs", "locks");
    const rm = fs.rm;
    const interrupted = vi.spyOn(fs, "rm").mockImplementation(async (name, options) => {
      if (path.dirname(String(name)) === locks && String(name).endsWith(".tmp")) throw new Error("interrupted");
      return rm(name, options);
    });
    await expect(local.claim(original, "msg_early")).rejects.toThrow();
    interrupted.mockRestore();
    const names = await fs.readdir(locks);
    expect(names).toHaveLength(2);
    const lock = path.join(locks, names.find((name) => name.endsWith(".lock"))!);
    const temp = path.join(locks, names.find((name) => name.endsWith(".tmp"))!);
    const lease = JSON.parse(await fs.readFile(lock, "utf8"));
    expect((await fs.lstat(lock)).nlink).toBe(2);
    const peer = createPendingInputStore(dir);
    await expect(peer.list(id)).rejects.toThrow();
    expect(await fs.readFile(temp, "utf8")).toBe(JSON.stringify(lease));
    await fs.writeFile(lock, JSON.stringify({ ...lease, pid: 2147483647 }));
    expect(await peer.list(id)).toEqual([original]);
    expect(await fs.readdir(locks)).toEqual([]);
    expect(await peer.claim(original, "msg_once")).toMatchObject({ state: "claimed" });
    expect(await local.claim(original, "msg_twice")).toBeNull();
  });

  it("临时副本归属或进程状态无法证实时拒绝清理，不动无关硬链接", async () => {
    const dir = path.join(root, "unverified");
    const id = "sess_unverified";
    const local = createPendingInputStore(dir);
    const original = await local.put(draft(id));
    const file = path.join(dir, "pending-inputs", "locks", createHash("sha256").update("pending-inputs").digest("hex") + ".lock");
    const temp = file + "." + randomUUID() + ".tmp";
    const other = path.join(dir, "unrelated");
    const lease = { pid: 2147483647, processStartId: "123", taskId: "pending-inputs", routeId: null, leaseToken: randomUUID() };
    await fs.writeFile(file, JSON.stringify(lease));
    await fs.link(file, temp);
    const untouched = async () => {
      const before = await fs.readFile(file, "utf8");
      await expect(local.list(id)).rejects.toThrow();
      expect(await fs.readFile(file, "utf8")).toBe(before);
      expect(await fs.readFile(temp, "utf8")).toBe(before);
    };
    const probe = process.kill;
    const unknown = vi.spyOn(process, "kill").mockImplementation((pid, signal) => {
      if (pid === lease.pid && signal === 0) throw Object.assign(new Error("unknown"), { code: "EACCES" });
      return probe(pid, signal);
    });
    await untouched();
    unknown.mockRestore();
    for (const invalid of [{ processStartId: "" }, { taskId: "other" }, { leaseToken: "bad" }]) {
      await fs.writeFile(file, JSON.stringify({ ...lease, ...invalid }));
      await untouched();
    }
    await fs.writeFile(file, JSON.stringify(lease));
    const changed = JSON.stringify({ ...lease, leaseToken: randomUUID() });
    const replaced = vi.spyOn(process, "kill").mockImplementation((pid, signal) => {
      if (pid === lease.pid && signal === 0) {
        writeFileSync(temp, changed);
        throw Object.assign(new Error("gone"), { code: "ESRCH" });
      }
      return probe(pid, signal);
    });
    await expect(local.list(id)).rejects.toThrow();
    replaced.mockRestore();
    expect(await fs.readFile(file, "utf8")).toBe(changed);
    expect(await fs.readFile(temp, "utf8")).toBe(changed);
    await fs.writeFile(file, JSON.stringify(lease));
    await fs.link(file, other);
    await untouched();
    await fs.unlink(temp);
    await fs.writeFile(temp, JSON.stringify(lease));
    await untouched();
    expect((await fs.lstat(other)).nlink).toBe(2);
    expect(await fs.readFile(other, "utf8")).toBe(JSON.stringify(lease));
    await fs.unlink(other);
    expect(await local.list(id)).toEqual([original]);
    expect(await fs.readFile(temp, "utf8")).toBe(JSON.stringify(lease));
  });
});

import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { afterEach, describe, expect, it, vi } from "vitest";
import { openSecureStorage } from "@innocenceharness/secure-storage-node";
import {
  createTurnReviewStore, sha256Bytes, sha256Hex, type TurnReviewRecord, type TurnReviewInputFile, type TurnReviewScope,
} from "../src/index.ts";

const roots: string[] = [];
afterEach(async () => {
  for (const root of roots.splice(0)) await fs.rm(root, { recursive: true, force: true, maxRetries: 4 });
});

async function fixture() {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), "review-store-"));
  roots.push(base);
  const storage = await openSecureStorage(path.join(base, "private"), { dirs: [] });
  const scope: TurnReviewScope = { sessionId: "s", routeId: "main", turnId: "turn-1", workspaceRoot: path.join(base, "offline") };
  const record: TurnReviewRecord = { ...scope, files: [change("旧\r\n", "新\n")], issues: [] };
  return { base, storage, scope, record, store: createTurnReviewStore(storage) };
}

const bytes = (value: string) => Buffer.from(value, "utf8");
const hash = (value: string) => sha256Bytes(bytes(value));

function change(before: string | null, after: string | null, file = "目录/例.ts"): TurnReviewInputFile {
  return { path: file, sources: ["write", "edit", "write"],
    before: before === null ? null : bytes(before), after: after === null ? null : bytes(after) };
}

describe("会话独占的按轮存储", () => {
  it("只存净变更，空文件和不存在有别，同内容跨文件去重，重开后校验原字节", async () => {
    const { storage, scope, record, store } = await fixture();
    record.files.push(change("新\n", null, "deleted"), change(null, "", "empty"), change("same", "same", "same"));
    record.issues = ["interrupted", "unverified", "unverified"];
    await store.save(record);
    const opened = createTurnReviewStore(storage);
    const read = await opened.read(scope);
    expect(read).toMatchObject({ ...scope, issues: ["interrupted", "unverified"], version: expect.stringMatching(/^[a-f0-9]{64}$/) });
    expect(read?.files).toHaveLength(3);
    expect(read?.files).toContainEqual({
      path: "目录/例.ts", beforeHash: hash("旧\r\n"), afterHash: hash("新\n"), sources: ["write", "edit"],
    });
    expect(read?.files).toContainEqual({ path: "empty", beforeHash: null, afterHash: hash(""), sources: ["write", "edit"] });
    expect((await storage.listDir("objects")).sort()).toEqual([hash("旧\r\n"), hash("新\n"), hash("")].sort());
    expect(Buffer.from(await opened.content(hash("旧\r\n")))).toEqual(bytes("旧\r\n"));
    expect(await opened.get(scope)).toEqual(read);
    await expect(fs.stat(scope.workspaceRoot)).rejects.toHaveProperty("code", "ENOENT");
  });

  it("按会话、路由、持久轮次和工作区锁定，重复发布须是完全相同的记录", async () => {
    const { storage, scope, record, store } = await fixture();
    await store.save(record);
    const original = await store.read(scope);
    for (const key of ["turnId", "sessionId", "routeId", "workspaceRoot"] as const) {
      expect(await store.read({ ...scope, [key]: scope[key] + "-other" })).toBeNull();
    }
    const opened = createTurnReviewStore(storage);
    await opened.save(record);
    await expect(opened.save({ ...record, files: [change(null, "replacement")] })).rejects.toThrow();
    await expect(opened.save({ ...record, workspaceRoot: scope.workspaceRoot + "-other" })).rejects.toThrow();
    await expect(opened.save({ ...record, sessionId: "another" })).rejects.toThrow();
    await expect(opened.clear("another")).rejects.toThrow();
    expect(await opened.read(scope)).toEqual(original);
    expect(await storage.fileExists("objects/" + hash("replacement"))).toBe(false);
  });

  it("发布前拍下不可变副本，错误和额外工具字段不会出现在清单", async () => {
    const { storage, scope, record, store } = await fixture();
    const request = { ...record, message: "private-value", files: [{ ...record.files[0], toolArgs: "private-value" }] };
    const pending = store.save(request);
    request.files[0].after?.fill(0);
    request.files[0].path = "replaced";
    await pending;
    expect((await store.get(scope))?.files[0]).toMatchObject({ path: "目录/例.ts", afterHash: hash("新\n") });
    const [name] = await storage.listDir("checkpoints");
    const manifest = await storage.readTextFile("checkpoints/" + name);
    expect(manifest).not.toContain("private-value");
    expect(manifest).not.toContain("旧");
  });

  it("拒绝路径别名、元数据、重复路径与无证据来源，拒绝时不写对象", async () => {
    const { storage, scope, record, store } = await fixture();
    for (const file of ["../a", "a//b", "a/./b", ".Git/index", "folder/.git./HEAD", "a\\b", "C:/abs", "a:b", "file. "]) {
      await expect(store.save({ ...record, files: [change("a", "b", file)] })).rejects.toThrow();
    }
    await expect(store.save({ ...record, files: [...record.files, ...record.files] })).rejects.toThrow();
    await expect(store.save({ ...record, files: [{ ...record.files[0], sources: [] }] })).rejects.toThrow();
    expect(await store.get(scope)).toBeNull();
    await expect(store.content("../outside")).rejects.toThrow();
    expect(await storage.fileExists("objects/" + hash("a"))).toBe(false);
  });

  it("不覆盖同名损坏对象，查阅和重试失败且不包含正文或绝对路径", async () => {
    const { storage, scope, record, store } = await fixture();
    await store.save(record);
    const key = hash("新\n");
    await storage.writeFileAtomic("objects/" + key, "sensitive");
    for (const operation of [() => store.save(record), () => store.read(scope), () => store.content(key)]) {
      const error: unknown = await operation().catch((failure: unknown) => failure);
      expect(error).toBeInstanceOf(Error);
      expect(String(error)).not.toContain("sensitive");
      expect(String(error)).not.toContain(storage.root);
    }
    await expect(store.save({ ...record, turnId: "other" })).rejects.toThrow();
    expect(await storage.readTextFile("objects/" + key)).toBe("sensitive");
  });

  it("清单歧义时停止回收，其他有效历史仍可独立查阅", async () => {
    const { storage, scope, record, store } = await fixture();
    await store.save(record);
    const [name] = await storage.listDir("checkpoints");
    const other = { ...record, turnId: "second", files: [change(null, "keep")] };
    await store.save(other);
    const original = await storage.readTextFile("checkpoints/" + name);
    await storage.writeFileAtomic("checkpoints/" + name, original.replace("目录/例.ts", "wrong.ts"));
    await expect(store.read(scope)).rejects.toThrow();
    await expect(store.remove([other])).rejects.toThrow();
    expect(await store.read(other)).toMatchObject({ turnId: "second" });
    expect(await storage.fileExists("objects/" + hash("新\n"))).toBe(true);
  });

  it("超过单文件、整轮和条数预算时仅保留完整条目，不伪造空文件", async () => {
    const { storage, record } = await fixture();
    const store = createTurnReviewStore(storage, { maxFiles: 3, maxFileBytes: 4, maxTurnBytes: 5 });
    const files = [
      change("too big", "", "large"), change("a", "1234", "ok"), change(null, "2", "overflow"), change(null, "", "extra"),
    ];
    await store.save({ ...record, files });
    expect(await store.read(record)).toMatchObject({ issues: ["limit"], files: [{
      path: "ok", beforeHash: hash("a"), afterHash: hash("1234"),
    }] });
    expect(await storage.listDir("objects")).toHaveLength(2);
  });

  it("按持久顺序保留最近快照，跨路由共享对象，过期提示也有上限", async () => {
    const { storage, scope, record } = await fixture();
    const limits = { maxSnapshots: 2, maxExpired: 1 };
    const save = (turnId: string, after: string) => createTurnReviewStore(storage, limits).save({
      ...record, turnId, files: [change("shared", after)],
    });
    const store = createTurnReviewStore(storage, limits);
    await Promise.all([save("z", "oldest"), save("a", "second"), save("b", "third"), save("c", "last")]);
    expect(await store.get({ ...scope, turnId: "z" })).toBeNull();
    expect(await store.get({ ...scope, turnId: "a" })).toMatchObject({ files: [], issues: ["limit"] });
    expect(await store.get({ ...scope, turnId: "b" })).toMatchObject({ files: [{ afterHash: hash("third") }] });
    expect((await storage.listDir("objects")).sort()).toEqual([hash("shared"), hash("third"), hash("last")].sort());
    expect(await storage.listDir("checkpoints")).toHaveLength(3);
  });

  it("容量按唯一内容计算，重发回收和删会话不误删仍在引用的字节", async () => {
    const { storage, scope, record } = await fixture();
    const store = createTurnReviewStore(storage, { maxObjectBytes: 3 });
    const first = { ...record, files: [change("a", "b")] };
    const second = { ...record, files: [change("b", "c")], routeId: "alternate" };
    const third = { ...record, files: [change("c", "d")], turnId: "next" };
    await store.save(first);
    await store.save(second);
    expect((await store.read(first))?.files).toHaveLength(1);
    await store.save(third);
    expect(await store.read(first)).toMatchObject({ files: [], issues: ["limit"] });
    expect(await storage.fileExists("objects/" + hash("a"))).toBe(false);
    await expect(store.remove([second, { ...scope, sessionId: "other" }])).rejects.toThrow();
    expect(await store.read(second)).toBeTruthy();
    await store.remove([second, second]);
    expect(await store.read(second)).toBeNull();
    expect((await storage.listDir("objects")).sort()).toEqual([hash("c"), hash("d")].sort());
    await store.clear(scope.sessionId);
    expect(await store.read(third)).toBeNull();
    expect(await storage.listDir("objects")).toEqual([]);
    expect(await storage.listDir("checkpoints")).toEqual([]);
  });

  it("回收遇到占用时继续清理其余对象，重开后先完成回收再允许增加内容", async () => {
    const { storage, record } = await fixture();
    const limits = { maxSnapshots: 2, maxExpired: 1, maxObjectBytes: 2 };
    const locked = "objects/" + hash("a");
    const faulty = {
      ...storage, deleteFile: async (name: string) => {
        if (name === locked) throw Object.assign(new Error("busy"), { code: "EBUSY" });
        await storage.deleteFile(name);
      },
    };
    const save = (id: string) => createTurnReviewStore(faulty, limits).save({
      ...record, turnId: id, files: [change(null, id)],
    });
    await save("a");
    await save("b");
    await expect(save("c")).rejects.toThrow();
    const installed = await storage.listDir("objects");
    const stray = "objects/" + hash("later");
    await storage.writeFileAtomic(stray, "later");
    for (const name of ["d", "e", "f"]) await expect(save(name)).rejects.toThrow();
    expect(await storage.fileExists(stray)).toBe(false);
    expect((await storage.listDir("objects")).sort()).toEqual(installed.sort());
    const reopened = createTurnReviewStore(storage, limits);
    expect(await reopened.get({ ...record, turnId: "f" })).toBeNull();
    await reopened.save({ ...record, turnId: "f", files: [change(null, "f")] });
    expect((await storage.listDir("objects")).sort()).toEqual([hash("c"), hash("f")].sort());
  });

  it("独占根拒绝经链接读取、安装或删除其他目录内容", async () => {
    const { base, storage, scope, record, store } = await fixture();
    await store.save(record);
    const external = path.join(base, "outside");
    await fs.rename(storage.resolve("objects"), external);
    await fs.symlink(external, storage.resolve("objects"), process.platform === "win32" ? "junction" : "dir");
    await expect(store.read(scope)).rejects.toThrow();
    await expect(store.clear(scope.sessionId)).rejects.toThrow();
    await expect(store.save({ ...record, turnId: "next", files: [change(null, "change")] })).rejects.toThrow();
    expect((await fs.readdir(external)).sort()).toEqual([hash("旧\r\n"), hash("新\n")].sort());
  });

  it.each([true, false])("清单发布故障后按实际可见的清单回收，原子替换已完成 %s", async (installed) => {
    const { storage, record, store } = await fixture();
    await store.save(record);
    const write = storage.writeFileAtomic;
    const next = { ...record, turnId: "next", files: [change("新\n", "added")] };
    const faulty = createTurnReviewStore({
      ...storage,
      async writeFileAtomic(file, data) {
        if (!file.startsWith("checkpoints/")) return write(file, data);
        if (installed) await write(file, data);
        throw new Error("Interrupted");
      },
    });
    await expect(faulty.save(next)).rejects.toThrow();
    expect(await store.get(record)).toBeTruthy();
    expect(Boolean(await store.get(next))).toBe(installed);
    expect(await storage.fileExists("objects/" + hash("added"))).toBe(installed);
    await store.save(next);
    expect(await store.read(next)).toMatchObject({ files: [{ afterHash: hash("added") }] });
  });

  it("清单删除未生效时重新核对引用，保留已发布的文件", async () => {
    const { storage, record, store } = await fixture();
    await store.save(record);
    const faulty = createTurnReviewStore({
      ...storage, deleteFile: vi.fn(async (file) => {
        if (!file.startsWith("checkpoints/")) await storage.deleteFile(file);
      }),
    });
    await expect(faulty.remove([record])).rejects.toThrow();
    expect(await store.read(record)).toBeTruthy();
  });

  it("旧清单引用的对象丢失时不从新请求偷偷补回", async () => {
    const { storage, record, store } = await fixture();
    await store.save(record);
    const file = "objects/" + hash("新\n");
    await storage.deleteFile(file);
    await expect(store.save({ ...record, turnId: "next" })).rejects.toThrow();
    expect(await storage.fileExists(file)).toBe(false);
  });

  it("未决发布不露出半份清单，另一实例的发布与回收排在完成之后", async () => {
    const { storage, record, store } = await fixture();
    let writing!: () => void;
    let release!: () => void;
    const started = new Promise<void>((done) => { writing = done; });
    const barrier = new Promise<void>((done) => { release = done; });
    const delayed = createTurnReviewStore({
      ...storage,
      async writeFileAtomic(file, data) {
        if (file.startsWith("checkpoints/")) {
          writing();
          await barrier;
        }
        return storage.writeFileAtomic(file, data);
      },
    });
    const first = delayed.save(record);
    await started;
    const next = { ...record, turnId: "second", files: [change("新\n", "after")] };
    const second = store.save(next);
    try {
      expect(await store.get(record)).toBeNull();
      expect(await store.get(next)).toBeNull();
      expect(await storage.fileExists("objects/" + hash("旧\r\n"))).toBe(true);
    } finally {
      release();
      await Promise.all([first, second]);
    }
    expect(await store.get(record)).toBeTruthy();
    expect(await store.get(next)).toBeTruthy();
    expect(await storage.listDir("objects")).toHaveLength(3);
  });

  it("损坏的独占锁只中止发布，不强行删除也不影响已记历史", async () => {
    const { storage, record, store } = await fixture();
    await store.save(record);
    const file = "locks/" + sha256Hex("turn-review") + ".lock";
    await storage.writeFileAtomic(file, "{");
    await expect(store.save({ ...record, turnId: "next" })).rejects.toThrow();
    expect(await storage.readTextFile(file)).toBe("{");
    expect(await store.get(record)).toBeTruthy();
  });

  it("新一轮单独超过会话预算时仅记受限提示，不挤掉可保留的历史", async () => {
    const { storage, record } = await fixture();
    const store = createTurnReviewStore(storage, { maxObjectBytes: 3 });
    const small = { ...record, files: [change(null, "abc")] };
    const large = { ...record, turnId: "oversize" };
    await store.save(small);
    await store.save(large);
    expect(await store.get(small)).toMatchObject({ files: [{ afterHash: hash("abc") }] });
    expect(await store.get(large)).toMatchObject({ issues: ["limit"], files: [] });
    expect(await storage.listDir("objects")).toEqual([hash("abc")]);
  });

  it("对象被指向其他位置的硬链接替换时拒绝读取和复用", async () => {
    const { storage, record, store, base } = await fixture();
    await store.save(record);
    const key = hash("新\n");
    const external = path.join(base, "outside");
    await fs.link(storage.resolve("objects/" + key), external);
    await expect(store.content(key)).rejects.toThrow();
    await expect(store.get(record)).rejects.toThrow();
    await expect(store.save({ ...record, turnId: "again" })).rejects.toThrow();
    expect(await fs.readFile(external)).toEqual(bytes("新\n"));
  });
});

import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { openSecureStorage } from "@innocenceharness/secure-storage-node";
import { createGitAdapter } from "@innocenceharness/task-git";
import {
  TURN_REVIEW_MAX_FILE_BYTES, TURN_REVIEW_MAX_TURN_BYTES,
  acquireFileLock, copyTurnReviewArchive, createTurnReviewStore, sha256Bytes, sha256Hex,
  type TurnRestoreInput, type TurnReviewInputFile, type TurnReviewRecord,
} from "../src/index.ts";

const roots: string[] = [];
afterEach(async () => {
  for (const root of roots.splice(0)) await fs.rm(root, { recursive: true, force: true, maxRetries: 5 });
});

type Apply = TurnRestoreInput["apply"];
const apply = createGitAdapter().applyAccepted;
const bytes = (text: string) => Buffer.from(text, "utf8");
const hash = (text: string) => sha256Bytes(bytes(text));
function change(file: string, before: string | null, after: string | null): TurnReviewInputFile {
  return { path: file, sources: ["write", "edit"], before: before === null ? null : bytes(before),
    after: after === null ? null : bytes(after) };
}
const pair = () => [change("a", "old", "new"), change("b", "old-b", "new-b")];

async function fixture(files: TurnReviewInputFile[] = pair()) {
  const base = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "turn-restore-")));
  roots.push(base);
  const workspaceRoot = path.join(base, "workspace");
  await fs.mkdir(workspaceRoot);
  const local = (file: string) => path.join(workspaceRoot, file);
  const root = path.join(base, "private");
  const scope = { workspaceRoot, sessionId: "session", routeId: "main", turnId: "turn" };
  const key = sha256Hex(scope.sessionId);
  const storage = await openSecureStorage(path.join(root, key), { dirs: ["objects", "checkpoints"] });
  const store = createTurnReviewStore(storage);
  const record: TurnReviewRecord = { ...scope, files, issues: [] };
  for (const file of files) {
    await fs.mkdir(path.dirname(local(file.path)), { recursive: true });
    if (file.after !== null) await fs.writeFile(local(file.path), file.after);
  }
  await store.save(record);
  const initial = (await store.get(scope))!;
  const command: TurnRestoreInput = {
    scope, version: initial.version, paths: files.map((item) => item.path), authorize: async () => true, apply,
  };
  const manifest = "checkpoints/" + (await storage.listDir("checkpoints"))[0];
  return { base, storage, key, root, scope, local, record, store, command, manifest, initial };
}

describe("整文件审查事务", () => {
  it("写入端口只能读取所选文件，重复核验按各文件最新大小计入整批读取预算", async () => {
    const count = TURN_REVIEW_MAX_TURN_BYTES / TURN_REVIEW_MAX_FILE_BYTES;
    const files = Array.from({ length: count + 1 }, (_, i) => change(String(i), "old", null));
    const { store, local, command } = await fixture(files);
    let verified = false;
    const writer: Apply = async (input) => {
      if (input.mode !== "baseline" || !input.guard) throw new Error();
      const { read, beforeReplace } = input.guard;
      await expect(read("unselected")).rejects.toThrow();
      await expect(beforeReplace("1", true)).rejects.toThrow();
      for (let i = 0; i < count; i++) {
        await fs.writeFile(local(String(i)), Buffer.alloc(TURN_REVIEW_MAX_FILE_BYTES));
        expect((await read(String(i)))?.byteLength).toBe(TURN_REVIEW_MAX_FILE_BYTES);
      }
      expect((await read("0"))?.byteLength).toBe(TURN_REVIEW_MAX_FILE_BYTES);
      await fs.writeFile(local(String(count)), "x");
      await expect(read(String(count))).rejects.toMatchObject({ issue: "limit" });
      for (const { path } of files) await fs.unlink(local(path));
      expect(await read("0")).toBeNull();
      verified = true;
      return apply(input);
    };
    expect(await store.restore({ ...command, apply: writer })).toBe("applied");
    expect(verified).toBe(true);
  }, 30_000);

  it("真实批次按轮末字节复核增删改、空文件和二进制；只更新状态与版本，保留历史原文", async () => {
    const files = [
      change("a", "\uFEFF旧\r\n一\n二", "new\n"), change("added", null, "created"), change("deleted", "restore", null),
      change("empty", null, ""), change("empty-before", "", null),
      { ...change("nested/data", "", ""), before: Buffer.from([0, 255]), after: Buffer.from([1, 128]) },
    ];
    const { storage, local, scope, store, command, initial } = await fixture(files);
    const authorize = vi.fn(command.authorize);
    const run = vi.fn<Apply>(async (input) => {
      expect(authorize).toHaveBeenCalledOnce();
      expect((await store.get(scope))!.files.every((item) => item.restoration === "uncertain")).toBe(true);
      expect(input).toMatchObject({ mode: "baseline", root: scope.workspaceRoot,
        files: initial.files.map((entry) => ({ path: entry.path, expectedHash: entry.afterHash, restoreHash: entry.beforeHash })) });
      return apply(input);
    });
    expect(await store.restore({ ...command, authorize, apply: run })).toBe("applied");
    expect(run).toHaveBeenCalledOnce();
    const reopened = createTurnReviewStore(storage);
    const saved = await reopened.read(scope);
    expect(saved?.version).not.toBe(initial.version);
    expect(saved?.files).toEqual(initial.files.map((item) => ({ ...item, restoration: "restored" })));
    for (const file of files) {
      if (file.before === null) await expect(fs.stat(local(file.path))).rejects.toHaveProperty("code", "ENOENT");
      else expect(await fs.readFile(local(file.path))).toEqual(file.before);
      if (file.after !== null) expect(Buffer.from(await reopened.content(sha256Bytes(file.after)))).toEqual(file.after);
    }
    expect(await reopened.restore({ ...command, authorize, apply: run })).toBe("stale");
    expect(await reopened.restore({ ...command, version: saved!.version, authorize, apply: run })).toBe("stale");
    expect(authorize).toHaveBeenCalledOnce();
    expect(run).toHaveBeenCalledOnce();
  }, 30_000);

  it("选择集在调用时固定，不能增补路径，部分还原使其他旧审批过期", async () => {
    const { store, local, scope, command, initial } = await fixture();
    const paths = ["b"];
    const first = store.restore({ ...command, paths });
    paths.push("a");
    expect(await first).toBe("applied");
    expect(await fs.readFile(local("a"), "utf8")).toBe("new");
    expect(await fs.readFile(local("b"), "utf8")).toBe("old-b");
    const partial = (await store.get(scope))!;
    expect(partial.files[0]).toEqual(initial.files[0]);
    expect(partial.files[1].restoration).toBe("restored");
    expect(await store.restore({ ...command, paths: ["a"] })).toBe("stale");
    expect(await store.restore({ ...command, version: partial.version, paths: ["a"] })).toBe("applied");
  });

  it("错误服务、路径、版本、工作区、空集与重复路径均在授权前拒绝", async () => {
    const { store, scope, command, initial, base } = await fixture();
    const authorize = vi.fn(command.authorize);
    const writer = vi.fn(command.apply);
    for (const extra of [
      { version: "stale" }, { paths: [] }, { paths: ["a", "a"] }, { paths: ["unknown"] }, { paths: ["../a"] },
      { scope: { ...scope, workspaceRoot: base } }, { scope: { ...scope, sessionId: "another" } },
      { scope: { ...scope, turnId: "another" } }, { scope: { ...scope, routeId: "another" } },
    ]) expect(await store.restore({ ...command, ...extra, authorize, apply: writer })).toBe("stale");
    expect(authorize).not.toHaveBeenCalled();
    expect(writer).not.toHaveBeenCalled();
    expect(await store.get(scope)).toEqual(initial);
  });

  it("无明确授权或授权异常时不执行且不写入状态", async () => {
    const { store, scope, command, initial } = await fixture();
    const writer = vi.fn(command.apply);
    for (const authorize of [async () => false, async () => { throw new Error("Denied"); }, undefined, async () => "true"]) {
      expect(await store.restore({ ...command, authorize: authorize as TurnRestoreInput["authorize"], apply: writer })).toBe("denied");
    }
    expect(writer).not.toHaveBeenCalled();
    expect(await store.get(scope)).toEqual(initial);
  });

  it("继承、非主路由、中止、未完整或损坏记录只读；其他路径缺证据不影响已核实路径", async () => {
    const { store, command, record } = await fixture();
    const authorize = vi.fn(command.authorize);
    for (const [turnId, routeId, issues] of [
      ["fork_x", "main", []], ["other", "alt", []], ["cancelled", "main", ["interrupted"]],
      ["limited", "main", ["limit"]], ["failure", "main", ["storage"]], ["ok", "main", ["ignored", "changed", "unverified"]],
    ] as const) {
      const scope = { ...record, turnId, routeId, issues: [...issues] };
      await store.save(scope);
      const version = (await store.read(scope))!.version;
      expect(await store.restore({ ...command, scope, version, authorize })).toBe(turnId === "ok" ? "applied" : "stale");
    }
    expect(authorize).toHaveBeenCalledOnce();
  });

  it("授权期间最后一项被手改时整组保持不变，不授权已过期的工作区", async () => {
    const { store, scope, local, command, initial } = await fixture();
    const writer = vi.fn(command.apply);
    const authorize = async () => {
      await fs.writeFile(local("b"), "manual");
      return true;
    };
    expect(await store.restore({ ...command, authorize, apply: writer })).toBe("conflict");
    expect(writer).not.toHaveBeenCalled();
    expect(await fs.readFile(local("a"), "utf8")).toBe("new");
    expect(await fs.readFile(local("b"), "utf8")).toBe("manual");
    expect(await store.get(scope)).toEqual(initial);
  });

  it("工作区链接、硬链接、目录替换与删除后重建均阻止写入", async () => {
    const { base, store, scope, local, command } = await fixture([change("a", "old", "new"), change("nested/b", "old", null)]);
    const writer = vi.fn(command.apply);
    const write = () => store.restore({ ...command, apply: writer });
    await fs.writeFile(local("nested/b"), "manual");
    expect(await write()).toBe("conflict");
    await fs.unlink(local("nested/b"));
    await fs.link(local("a"), local("extra"));
    expect(await write()).toBe("conflict");
    await fs.unlink(local("extra"));
    const outside = path.join(base, "outside");
    await fs.rename(local("nested"), outside);
    await fs.symlink(outside, local("nested"), process.platform === "win32" ? "junction" : "dir");
    expect(await write()).toBe("conflict");
    await fs.unlink(local("nested"));
    await fs.mkdir(local("nested"));
    const swapped = path.join(base, "swapped");
    const authorize = async () => {
      await fs.rename(scope.workspaceRoot, swapped);
      await fs.mkdir(scope.workspaceRoot);
      await fs.writeFile(local("a"), "new");
      return true;
    };
    expect(await store.restore({ ...command, authorize, apply: writer })).toBe("conflict");
    expect(writer).not.toHaveBeenCalled();
    expect(await fs.readdir(outside)).toEqual([]);
  });
});

describe("持久化、故障和重放", () => {
  it("存在活跃租约时直接拒绝，保留原令牌，释放后可重新审批", async () => {
    const { storage, store, command } = await fixture();
    const holder = await acquireFileLock(storage, "locks", "turn-review", { taskId: "turn-review" });
    const authorize = vi.fn(command.authorize);
    try {
      expect(await store.restore({ ...command, authorize })).toBe("failed");
      expect(authorize).not.toHaveBeenCalled();
      expect(JSON.parse(await fs.readFile(holder.lockPath, "utf8"))).toEqual(holder.lease);
    } finally {
      await holder.release();
    }
    expect(await store.restore({ ...command, authorize })).toBe("applied");
    expect(authorize).toHaveBeenCalledOnce();
  });

  it("已写入后无法确认释放租约时不能报告未改动", async () => {
    const { storage, scope, local, command, store } = await fixture();
    const faulty = createTurnReviewStore({
      ...storage, async deleteFile(relative) {
        if (relative.startsWith("locks/")) throw new Error("Busy");
        await storage.deleteFile(relative);
      },
    });
    expect(await faulty.restore(command)).toBe("uncertain");
    expect(await fs.readFile(local("a"), "utf8")).toBe("old");
    expect((await store.get(scope))!.files.every((file) => file.restoration === "restored")).toBe(true);
  });

  it("同一路径的两轮分别按各自终值判断；竞争同一版本的审批只有一个可执行", async () => {
    const { local, store, storage, command, record } = await fixture([change("a", "old", "new")]);
    await fs.writeFile(local("a"), "last");
    const other = { ...record, turnId: "next", files: [change("a", "new", "last")] };
    await store.save(other);
    expect(await store.restore(command)).toBe("conflict");
    const authorize = vi.fn(command.authorize);
    const request = { ...command, scope: other, version: (await store.get(other))!.version, authorize };
    const parallel = createTurnReviewStore(storage);
    expect(await Promise.all([store.restore(request), parallel.restore(request)])).toEqual(["applied", "stale"]);
    expect(authorize).toHaveBeenCalledOnce();
    expect(await fs.readFile(local("a"), "utf8")).toBe("new");
    expect(await store.restore(command)).toBe("applied");
    expect(await fs.readFile(local("a"), "utf8")).toBe("old");
  });

  it("失败和伪造成功回执仍须复核现场与备份，不能标记为成功", async () => {
    const { store, scope, command, initial } = await fixture();
    const attempts: Apply[] = [
      async () => ({ applied: ["a", "b"], conflicts: [] }),
      async () => { throw new Error("Failure"); },
      async (input) => {
        await input.journal!.backup("a", bytes("forged"));
        throw new Error("Bad backup");
      },
    ];
    for (const write of attempts) {
      expect(await store.restore({ ...command, apply: write })).toBe("failed");
      expect(await store.get(scope)).toEqual(initial);
    }
  });

  it.each([false, true])("真实写入器部分应用后遇手改，按实际回滚结果报告，已应用项也被手改 %s", async (partial) => {
    const { store, local, command, initial, scope, storage } = await fixture();
    const writer: Apply = async (input) => {
      const hook = input.journal!;
      return apply({
        ...input,
        journal: { ...hook, async write(progress) {
          await hook.write(progress);
          if (progress.entries[0]?.applied && !progress.entries[1]?.applied) {
            await fs.writeFile(local("b"), "manual");
            if (partial) await fs.writeFile(local("a"), "changed");
          }
        } },
      });
    };
    expect(await store.restore({ ...command, apply: writer })).toBe(partial ? "uncertain" : "conflict");
    expect(await fs.readFile(local("a"), "utf8")).toBe(partial ? "changed" : "new");
    expect(await fs.readFile(local("b"), "utf8")).toBe("manual");
    const saved = await createTurnReviewStore(storage).get(scope);
    if (partial) expect(saved?.files.map((file) => file.restoration)).toEqual(["uncertain", "uncertain"]);
    else expect(saved).toEqual(initial);
  });

  it("写入中断后整组持久化未核实状态，重启后不能重复写入", async () => {
    const { storage, store, local, scope, command, initial } = await fixture();
    const write: Apply = async () => {
      await fs.writeFile(local("a"), "old");
      throw new Error("Interrupted");
    };
    expect(await store.restore({ ...command, apply: write })).toBe("uncertain");
    const reopened = createTurnReviewStore(storage);
    const pending = (await reopened.get(scope))!;
    expect(pending.version).not.toBe(initial.version);
    expect(pending.files.every((entry) => entry.restoration === "uncertain")).toBe(true);
    const authorize = vi.fn(command.authorize);
    expect(await reopened.restore({ ...command, version: pending.version, authorize })).toBe("uncertain");
    expect(authorize).not.toHaveBeenCalled();
    expect(await fs.readFile(local("b"), "utf8")).toBe("new-b");
  });

  it.each([false, true])("未决清单写入故障阻止工作区改动，已安装 %s", async (installed) => {
    const { storage, manifest, scope, initial, store, command } = await fixture();
    const faulty = createTurnReviewStore({
      ...storage, async writeFileAtomic(name, content) {
        if (name !== manifest || !String(content).includes("uncertain")) return storage.writeFileAtomic(name, content);
        if (installed) await storage.writeFileAtomic(name, content);
        throw new Error("Interrupted");
      },
    });
    const writer = vi.fn(command.apply);
    expect(await faulty.restore({ ...command, apply: writer })).toBe("failed");
    expect(writer).not.toHaveBeenCalled();
    expect(await store.get(scope)).toEqual(initial);
  });

  it("完成状态持久化失败不能报告成功，已更改项阻止其他文件冒险重试", async () => {
    const { storage, manifest, local, scope, store, command } = await fixture();
    const faulty = createTurnReviewStore({
      ...storage, async writeFileAtomic(name, content) {
        if (name === manifest && String(content).includes("restored")) throw new Error("Interrupted");
        return storage.writeFileAtomic(name, content);
      },
    });
    expect(await faulty.restore({ ...command, paths: ["a"] })).toBe("uncertain");
    expect(await fs.readFile(local("a"), "utf8")).toBe("old");
    const pending = (await store.get(scope))!;
    expect(pending.files[0].restoration).toBe("uncertain");
    expect(pending.files[1].restoration).toBeUndefined();
    expect(await store.restore({ ...command, paths: ["b"], version: pending.version })).toBe("uncertain");
    expect(await fs.readFile(local("b"), "utf8")).toBe("new-b");
  });

  it("不信任审批前后的损坏证据或被篡改的状态字段", async () => {
    const { storage, store, command, manifest, local } = await fixture();
    const writer = vi.fn(command.apply);
    const authorize = vi.fn(command.authorize);
    const file = "objects/" + hash("new");
    await storage.writeFileAtomic(file, "bad");
    expect(await store.restore({ ...command, apply: writer, authorize })).toBe("failed");
    expect(authorize).not.toHaveBeenCalled();
    await storage.writeFileAtomic(file, "new");
    const original = await storage.readTextFile(manifest);
    const tamper = async () => {
      const parsed = JSON.parse(original);
      parsed.files[0].restoration = "restored";
      await storage.writeFileAtomic(manifest, JSON.stringify(parsed, null, 2));
      return true;
    };
    expect(await store.restore({ ...command, apply: writer, authorize: tamper })).toBe("failed");
    expect(writer).not.toHaveBeenCalled();
    expect(await fs.readFile(local("a"), "utf8")).toBe("new");
  });

  it("许可之后原始备份被破坏时，实际写入器在改动首个文件前中止", async () => {
    const { store, storage, command, local } = await fixture();
    const writer: Apply = async (input) => {
      await storage.writeFileAtomic("objects/" + hash("new-b"), "other");
      return apply(input);
    };
    expect(await store.restore({ ...command, apply: writer })).toBe("uncertain");
    expect(await fs.readFile(local("a"), "utf8")).toBe("new");
    expect(await fs.readFile(local("b"), "utf8")).toBe("new-b");
  });

  it("无状态老清单无需迁移，切换数据根保留还原状态，退役按引用回收", async () => {
    const { base, root, key, storage, store, scope, manifest, command, record } = await fixture();
    const old = await storage.readTextFile(manifest);
    expect(old).not.toContain("restoration");
    expect(await store.restore({ ...command, paths: ["a"] })).toBe("applied");
    const target = await openSecureStorage(path.join(base, "new-root"), { dirs: ["temp"] });
    await copyTurnReviewArchive(root, target, key);
    const copiedStorage = await openSecureStorage(target.resolve(key), { dirs: [] });
    const copied = createTurnReviewStore(copiedStorage, { maxSnapshots: 1, maxExpired: 1 });
    const restored = await store.get(scope);
    expect(await copied.get(scope)).toEqual(restored);
    expect(restored?.files[0].restoration).toBe("restored");
    await copied.save({ ...record, turnId: "another", files: [change("x", null, "old")] });
    expect(await copied.get(scope)).toMatchObject({ files: [], issues: ["limit"] });
    expect(await copiedStorage.listDir("objects")).toEqual([hash("old")]);
    await copied.clear(scope.sessionId);
    expect(await copiedStorage.listDir("objects")).toEqual([]);
    expect(await store.get(scope)).toEqual(restored);
  });
});

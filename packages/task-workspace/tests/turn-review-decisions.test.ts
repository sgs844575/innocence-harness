import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { afterEach, describe, expect, it, vi } from "vitest";
import { openSecureStorage } from "@innocenceharness/secure-storage-node";
import { createGitAdapter } from "@innocenceharness/task-git";
import {
  copyTurnReviewArchive, createTurnReviewStore, sha256Bytes, sha256Hex, turnReviewDiff,
  type TurnDecisionInput, type TurnRestoreInput, type TurnReviewRecord,
} from "../src/index.ts";

const roots: string[] = [];
afterEach(async () => {
  for (const root of roots.splice(0)) await fs.rm(root, { recursive: true, force: true, maxRetries: 4 });
});

const before = Buffer.from("\uFEFF一\r\nsame\n二\nsame\n末行");
const after = Buffer.from("\uFEFF新\nsame\n新增\r\n第二\nsame\n末行\n");
const middle = Buffer.from("\uFEFF新\nsame\n二\nsame\n末行\n");
const file = "src.txt";
const refs = turnReviewDiff(file, before, after).hunks.map((item) => item.ref);
const parts = (...indices: number[]) => [{ path: file, refs: indices.map((i) => refs[i]) }];
const apply = createGitAdapter().applyAccepted;

async function fixture() {
  const base = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "turn-decisions-")));
  roots.push(base);
  const root = path.join(base, "private");
  const workspaceRoot = path.join(base, "files");
  await fs.mkdir(workspaceRoot);
  const local = (name: string) => path.join(workspaceRoot, name);
  const scope = { sessionId: "s", routeId: "main", turnId: "t", workspaceRoot };
  const key = sha256Hex(scope.sessionId);
  const storage = await openSecureStorage(path.join(root, key), { dirs: ["objects", "checkpoints"] });
  const store = createTurnReviewStore(storage);
  const record: TurnReviewRecord = { ...scope, issues: [], files: [
    { path: file, sources: ["edit"], before, after },
    { path: "added", sources: ["write"], before: null, after: Buffer.from([0, 255]) },
  ] };
  await fs.writeFile(local(file), after);
  await fs.writeFile(local("added"), record.files[1].after!);
  await store.save(record);
  const original = (await store.read(scope))!;
  const latest = async () => (await createTurnReviewStore(storage).read(scope))!;
  const decision: TurnDecisionInput = {
    scope, version: original.version, action: "accept", paths: [file], authorize: async () => true,
  };
  const restore: TurnRestoreInput = { scope, version: original.version, paths: [file], authorize: async () => true, apply };
  const [name] = await storage.listDir("checkpoints");
  return { base, root, key, storage, record, scope, original, local, latest, store, decision, restore, manifest: "checkpoints/" + name };
}

describe("文件和区块的按轮决定", () => {
  it("直接读取旧版整文件清单，不要求补写版本链，仍防止撤销历史还原", async () => {
    const { scope, manifest, storage, store, decision, latest } = await fixture();
    const payload = {
      checkpointId: sha256Hex(JSON.stringify([scope.sessionId, scope.routeId, scope.turnId])),
      taskId: scope.sessionId, routeId: scope.routeId, turnId: scope.turnId,
      files: [
        { path: file, exists: true, hash: sha256Bytes(before), mode: null, binary: false, sources: ["edit"],
          afterHash: sha256Bytes(after), beforeBytes: before.length, afterBytes: after.length },
        { path: "added", exists: false, hash: null, mode: null, binary: false, sources: ["write"],
          afterHash: sha256Bytes(Buffer.from([0, 255])), beforeBytes: 0, afterBytes: 2, restoration: "restored" },
      ],
      schema: 1, workspaceRoot: scope.workspaceRoot, sequence: 1, expired: false, issues: [],
    };
    const version = sha256Hex(JSON.stringify(payload));
    const old = JSON.stringify({ ...payload, version }, null, 2);
    await storage.writeFileAtomic(manifest, old);
    expect((await latest()).files[1].restoration).toBe("restored");
    expect(await store.decide({ ...decision, version, paths: ["added"], action: "reopen" })).toBe("stale");
    expect(await storage.readTextFile(manifest)).toBe(old);
    expect(await store.decide({ ...decision, version, parts: parts(0) })).toBe("accepted");
    expect((await latest()).files[1].restoration).toBe("restored");
  });

  it("有手改仍可接受，重开只改变清单且不能让旧审批重新有效", async () => {
    const { original, store, decision, restore, local, latest } = await fixture();
    await fs.writeFile(local(file), "manual");
    expect(await store.decide(decision)).toBe("accepted");
    const accepted = await latest();
    expect(accepted.files[0]).toEqual({ ...original.files[0], accepted: true });
    expect(await store.decide({ ...decision, version: accepted.version, action: "reopen", parts: parts(0) })).toBe("stale");
    expect(await store.restore({ ...restore, version: accepted.version })).toBe("stale");
    expect(await store.decide({ ...decision, version: accepted.version, action: "reopen" })).toBe("reopened");
    const reopened = await latest();
    expect(reopened.files).toEqual(original.files);
    expect(new Set([accepted.version, original.version, reopened.version]).size).toBe(3);
    expect(await store.restore(restore)).toBe("stale");
    expect(await store.decide(decision)).toBe("stale");
    expect(await fs.readFile(local(file), "utf8")).toBe("manual");
  });

  it("部分决定只能逐块重开，所有区块已接受时才能整体重开", async () => {
    const { store, decision, latest } = await fixture();
    expect(await store.decide({ ...decision, parts: parts(2, 0) })).toBe("accepted");
    const partial = await latest();
    expect(partial.files[0].hunkDecisions).toEqual([0, 2].map((i) => ({ ref: refs[i], state: "accepted" })));
    for (const action of ["accept", "reopen"] as const) {
      expect(await store.decide({ ...decision, version: partial.version, action })).toBe("stale");
    }
    expect(await store.decide({ ...decision, version: partial.version, action: "reopen", parts: parts(0) })).toBe("reopened");
    expect((await latest()).files[0].hunkDecisions).toEqual([{ ref: refs[2], state: "accepted" }]);
    expect(await store.decide({ ...decision, version: (await latest()).version, parts: parts(1, 0) })).toBe("accepted");
    expect(await store.decide({ ...decision, version: (await latest()).version, action: "reopen" })).toBe("reopened");
    expect((await latest()).files[0]).not.toHaveProperty("hunkDecisions");
  });

  it("整文件与区块混合还原、重启和后续分批均以原始证据为准，无额外持久对象", async () => {
    const { scope, original, store, storage, restore, local, latest } = await fixture();
    const objects = (await storage.listDir("objects")).sort();
    expect(await store.restore({ ...restore, paths: ["added", file], parts: parts(1) })).toBe("applied");
    expect(await fs.readFile(local(file))).toEqual(middle);
    await expect(fs.stat(local("added"))).rejects.toHaveProperty("code", "ENOENT");
    const partial = await latest();
    expect(partial.files[1].restoration).toBe("restored");
    expect(partial.files[0]).toEqual({ ...original.files[0], hunkDecisions: [{ state: "restored", ref: refs[1] }] });
    const reopened = createTurnReviewStore(storage);
    expect(await reopened.restore({ ...restore, version: partial.version })).toBe("stale");
    expect(await reopened.restore({ ...restore, version: partial.version, parts: parts(2, 0) })).toBe("applied");
    expect(await fs.readFile(local(file))).toEqual(before);
    const saved = await reopened.get(scope);
    expect(saved?.files[0].hunkDecisions).toEqual(refs.map((ref) => ({ ref, state: "restored" })));
    expect((await storage.listDir("objects")).sort()).toEqual(objects);
  });

  it("保留已接受内容，其他区域的手改也会阻断整批，已还原区块禁止撤回", async () => {
    const { store, decision, restore, local, latest } = await fixture();
    expect(await store.decide({ ...decision, parts: parts(0) })).toBe("accepted");
    let version = (await latest()).version;
    expect(await store.restore({ ...restore, version, parts: parts(0) })).toBe("stale");
    expect(await store.restore({ ...restore, version, parts: parts(1) })).toBe("applied");
    version = (await latest()).version;
    expect(await store.decide({ ...decision, version, action: "reopen", parts: parts(1) })).toBe("stale");
    await fs.writeFile(local(file), Buffer.concat([Buffer.from("!"), middle]));
    expect(await store.restore({ ...restore, version, paths: ["added", file], parts: parts(2) })).toBe("conflict");
    expect(await fs.readFile(local("added"))).toEqual(Buffer.from([0, 255]));
    expect((await latest()).version).toBe(version);
    await fs.writeFile(local(file), middle);
    expect(await store.restore({ ...restore, version, parts: parts(2) })).toBe("applied");
    expect(await fs.readFile(local(file))).toEqual(Buffer.from("\uFEFF新\nsame\n二\nsame\n末行"));
    expect((await latest()).files[0].hunkDecisions?.map(({ state }) => state)).toEqual(["accepted", "restored", "restored"]);
  });

  it("伪造、重复、空集、跨文件及非主会话选择均在授权前整批拒绝", async () => {
    const { store, restore, scope, decision, latest, original } = await fixture();
    const authorize = vi.fn(async () => true);
    for (const invalid of [
      { paths: [] }, { paths: [file, file] }, { paths: ["missing"] }, { paths: ["added"], parts: parts(0) },
      { parts: parts() }, { parts: parts(0, 0) }, { parts: [...parts(0), ...parts(1)] },
      { parts: [{ path: file, refs: ["a".repeat(64)] }] }, { paths: ["added"], parts: [{ path: "added", refs }] },
      { scope: { ...scope, routeId: "other" } }, { scope: { ...scope, turnId: "fork_x" } },
      { scope: { ...scope, sessionId: "other" } }, { scope: { ...scope, workspaceRoot: scope.workspaceRoot + "-other" } },
    ]) {
      expect(await store.decide({ ...decision, ...invalid, authorize })).toBe("stale");
      expect(await store.restore({ ...restore, ...invalid, authorize })).toBe("stale");
    }
    expect(authorize).not.toHaveBeenCalled();
    expect(await latest()).toEqual(original);
  });

  it("拒绝授权不留局部决定，首次异步等待前复制全部路径和引用", async () => {
    const { store, decision, original, latest } = await fixture();
    const target = { ...decision, paths: ["added", file], parts: parts(1) };
    expect(await store.decide({ ...target, authorize: async () => false })).toBe("denied");
    expect(await latest()).toEqual(original);
    const applying = store.decide(target);
    target.paths.splice(0);
    target.parts[0].refs[0] = refs[2];
    expect(await applying).toBe("accepted");
    expect((await latest()).files).toMatchObject([{ hunkDecisions: [{ ref: refs[1], state: "accepted" }] }, { accepted: true }]);
  });

  it("同版本竞争只提交一组决定，授权期间的引用变化不影响原选择", async () => {
    const { store, storage, decision, restore, latest, local } = await fixture();
    const competing = createTurnReviewStore(storage);
    const picked = parts(1);
    const authorize = vi.fn(async () => {
      picked[0].refs[0] = refs[2];
      return true;
    });
    expect(await Promise.all([
      store.restore({ ...restore, authorize, parts: picked }),
      competing.decide({ ...decision, authorize, parts: parts(0) }),
    ])).toEqual(["applied", "stale"]);
    expect(authorize).toHaveBeenCalledOnce();
    expect((await latest()).files[0].hunkDecisions).toEqual([{ ref: refs[1], state: "restored" }]);
    expect(await fs.readFile(local(file))).toEqual(middle);
  });

  it("已有部分还原后再混合提交，后项拒绝时前项回滚到既有投影", async () => {
    const { store, restore, latest, local } = await fixture();
    expect(await store.restore({ ...restore, parts: parts(1) })).toBe("applied");
    const prior = await latest();
    const guarded: TurnRestoreInput["apply"] = (input) => {
      if (input.mode !== "baseline" || !input.guard) throw new Error("Missing guard");
      const guard = input.guard;
      return apply({
        ...input, guard: { ...guard, async beforeReplace(path, first) {
          await guard.beforeReplace(path, first);
          if (path === "added") throw new Error("Denied");
        } },
      });
    };
    expect(await store.restore({
      ...restore, version: prior.version, paths: [file, "added"], parts: parts(2), apply: guarded,
    })).toBe("failed");
    expect(await latest()).toEqual(prior);
    expect(await fs.readFile(local(file))).toEqual(middle);
    expect(await fs.readFile(local("added"))).toEqual(Buffer.from([0, 255]));
  });

  it("提交中断保留原有决定和原始字节，重开后整轮不可写", async () => {
    const { store, decision, restore, latest, local, original } = await fixture();
    expect(await store.decide({ ...decision, parts: parts(0) })).toBe("accepted");
    const accepted = await latest();
    expect(await store.restore({
      ...restore, version: accepted.version, parts: parts(1), apply: async () => {
        await fs.writeFile(local(file), middle);
        throw new Error("Interrupted");
      },
    })).toBe("uncertain");
    const pending = await latest();
    expect(pending.files[0]).toEqual({ ...accepted.files[0], restoration: "uncertain" });
    expect(await store.decide({ ...decision, version: pending.version, paths: ["added"] })).toBe("uncertain");
    expect(await store.restore({ ...restore, version: pending.version, paths: ["added"] })).toBe("uncertain");
    expect(Buffer.from(await store.content(original.files[0].beforeHash!))).toEqual(before);
    expect(Buffer.from(await store.content(original.files[0].afterHash!))).toEqual(after);
  });

  it.each([false, true])("决定发布异常不产生半份记录，已安装 %s", async (installed) => {
    const { storage, manifest, decision, latest, original } = await fixture();
    const faulty = createTurnReviewStore({
      ...storage, async writeFileAtomic(name, content) {
        if (name !== manifest) return storage.writeFileAtomic(name, content);
        if (installed) await storage.writeFileAtomic(name, content);
        throw new Error("Lost acknowledgment");
      },
    });
    expect(await faulty.decide({ ...decision, paths: [file, "added"], parts: parts(2) }))
      .toBe(installed ? "uncertain" : "failed");
    const current = await latest();
    if (installed) expect(current.files).toMatchObject([{ hunkDecisions: [{ ref: refs[2], state: "accepted" }] }, { accepted: true }]);
    else expect(current).toEqual(original);
  });

  it("已保存的决定必须匹配重建出的区块，即使清单本身的校验和可读", async () => {
    const { storage, store, manifest, root, key, base, decision, latest } = await fixture();
    expect(await store.decide({ ...decision, parts: parts(0) })).toBe("accepted");
    const accepted = JSON.parse(await storage.readTextFile(manifest));
    const target = await openSecureStorage(path.join(base, "target"), { dirs: ["temp"] });
    for (const extra of [
      { accepted: true }, { restoration: "restored" }, { hunkDecisions: [] },
      { hunkDecisions: [{ ref: refs[0], state: "unknown" }] },
      { hunkDecisions: [{ ref: refs[1], state: "accepted" }, { ref: refs[1], state: "restored" }] },
      { hunkDecisions: [{ ref: "a".repeat(64), state: "accepted" }] },
    ]) {
      const modified = structuredClone(accepted);
      Object.assign(modified.files[0], extra);
      delete modified.version;
      modified.version = sha256Hex(JSON.stringify(modified));
      await storage.writeFileAtomic(manifest, JSON.stringify(modified, null, 2));
      await expect(latest()).rejects.toThrow();
      await expect(copyTurnReviewArchive(root, target, key)).rejects.toThrow();
      expect(await store.decide({ ...decision, version: modified.version, paths: ["added"] })).toBe("failed");
    }
  });

  it("切换数据根逐字保留原始证据和既有决定，退役后仅保留过期标记", async () => {
    const { root, key, base, store, restore, record, scope, decision, latest } = await fixture();
    expect(await store.restore({ ...restore, parts: parts(1) })).toBe("applied");
    expect(await store.decide({
      ...decision, paths: [file, "added"], parts: parts(2), version: (await latest()).version,
    })).toBe("accepted");
    const accepted = await latest();
    const target = await openSecureStorage(path.join(base, "target"), { dirs: ["temp"] });
    const recheck = await copyTurnReviewArchive(root, target, key);
    await recheck();
    const copied = await openSecureStorage(target.resolve(key), { dirs: [] });
    const reopened = createTurnReviewStore(copied, { maxSnapshots: 1, maxExpired: 1 });
    expect(await reopened.read(scope)).toEqual(accepted);
    await reopened.save({ ...record, turnId: "later", files: [record.files[1]] });
    expect(await reopened.get(scope)).toMatchObject({ issues: ["limit"], files: [] });
    expect(await copied.listDir("objects")).toEqual([accepted.files[1].afterHash]);
    expect(await reopened.decide({ ...decision, version: accepted.version })).toBe("stale");
    expect(await latest()).toEqual(accepted);
  });

  it.each(["rollback", "published", "external"])("共同会话审查库按指针结果收尾，保留后来写入 %s", async (kind) => {
    const { root, key, base, scope, store, decision, original, latest } = await fixture();
    const target = await openSecureStorage(path.join(base, "target"), { dirs: ["temp"] });
    await copyTurnReviewArchive(root, target, key);
    expect(await store.decide(decision)).toBe("accepted");
    const incoming = await latest();
    expect(incoming.version).not.toBe(original.version);
    let settle!: (published: boolean) => Promise<void>;
    await copyTurnReviewArchive(root, target, key, (finish) => { settle = finish; });
    const read = async () => createTurnReviewStore(await openSecureStorage(target.resolve(key), { dirs: [] })).read(scope);
    expect(await read()).toEqual(incoming);
    const backups = await target.listDir("temp");
    expect(backups).toHaveLength(1);
    if (kind === "external") {
      await fs.writeFile(path.join(target.resolve(key), "added"), "kept");
      await expect(settle(false)).rejects.toThrow();
      expect(await target.listDir("temp")).toEqual(backups);
      expect(await fs.readFile(path.join(target.resolve(key), "added"), "utf8")).toBe("kept");
    } else {
      await settle(kind === "published");
      expect(await target.listDir("temp")).toEqual([]);
      expect(await read()).toEqual(kind === "published" ? incoming : original);
    }
    expect(await latest()).toEqual(incoming);
  });

  it("即使真实存在继承轮次与中止轮次，也不能授权或更改决定", async () => {
    const { store, record, decision, restore } = await fixture();
    for (const [turnId, issues] of [["fork_01", []], ["stop", ["interrupted"]], ["over", ["limit"]]] as const) {
      const scope = { ...record, turnId, issues: [...issues] };
      await store.save(scope);
      const version = (await store.read(scope))!.version;
      const authorize = vi.fn(async () => true);
      expect(await store.decide({ ...decision, scope, version, authorize, parts: parts(0) })).toBe("stale");
      expect(await store.restore({ ...restore, scope, version, authorize, parts: parts(0) })).toBe("stale");
      expect(authorize).not.toHaveBeenCalled();
    }
  });
});

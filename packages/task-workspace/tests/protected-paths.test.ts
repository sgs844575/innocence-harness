import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { openSecureStorage } from "@innocenceharness/secure-storage-node";
import { listJournals, writeJournal } from "../src/apply-journal.ts";
import { createContentStore, sha256Bytes } from "../src/content-store.ts";
import { createPatchEngine } from "../src/diff.ts";
import { diskHash, readWorkspaceBytes, resolveWorkspaceFile, scanWorkspace } from "../src/scanner.ts";

const dirs: string[] = [];
afterEach(async () => {
  for (const dir of dirs.splice(0)) {
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 4 });
  }
});

const indexPath = "child/.git/index";
const bytes = Buffer.from([0, 0x42, 0xff]);
const hash = sha256Bytes(bytes);

async function fixture() {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), "task-metadata-"));
  dirs.push(base);
  const root = path.join(base, "project");
  await fs.mkdir(path.join(root, "child", ".git"), { recursive: true });
  await fs.writeFile(path.join(root, indexPath), bytes);
  await fs.writeFile(path.join(root, "ordinary"), bytes);
  return { base, root };
}

async function transaction() {
  const { base, root } = await fixture();
  const storage = await openSecureStorage(path.join(base, "storage"));
  const engine = createPatchEngine({ storage, contentStore: createContentStore(storage) });
  return { root, storage, engine };
}

describe("任务工作区元数据保护", () => {
  it("快照不进入任何仓库元数据目录，也不采集工作树指针文件", async () => {
    const { root } = await fixture();
    await fs.mkdir(path.join(root, ".GIT"));
    await fs.writeFile(path.join(root, ".GIT", "config"), bytes);
    await fs.mkdir(path.join(root, "linked"));
    await fs.writeFile(path.join(root, "linked", ".Git"), bytes);
    await fs.writeFile(path.join(root, "child", ".gitignore"), bytes);
    const snapshot = await scanWorkspace(root);
    expect(snapshot.files.map((file) => file.path)).toEqual(["child/.gitignore", "ordinary"]);
    await expect(scanWorkspace(path.join(root, "child", ".git"))).rejects.toThrow(/unsafe/i);
  });

  it("读取、计算哈希和路径解析均拒绝直接指定的元数据路径", async () => {
    const { root } = await fixture();
    for (const relative of [indexPath, "child/.GIT/index", "child/.git. ./index", ".git"]) {
      await expect(readWorkspaceBytes(root, relative)).rejects.toThrow(/unsafe/i);
      await expect(diskHash(root, relative)).rejects.toThrow(/unsafe/i);
      expect(() => resolveWorkspaceFile(root, relative)).toThrow(/unsafe/i);
    }
    await expect(diskHash(path.join(root, "child", ".git"), "index")).rejects.toThrow(/unsafe/i);
  });

  it("反向应用在预检中拒绝整批，不改普通文件，不生成可重放的危险日志", async () => {
    const { root, storage, engine } = await transaction();
    const patches = ["ordinary", indexPath].map((file) => ({
      path: file, binary: true, hunks: [],
      before: { path: file, hash: null, exists: false, mode: null, binary: false },
      after: { path: file, hash, exists: true, mode: null, binary: true },
    }));
    await expect(engine.applyReverse({ root, patches })).rejects.toThrow(/unsafe/i);
    expect(await fs.readFile(path.join(root, indexPath))).toEqual(bytes);
    expect(await fs.readFile(path.join(root, "ordinary"))).toEqual(bytes);
    expect(await listJournals(storage)).toEqual([]);
  });

  it("旧日志含受保护路径时在任何回滚前整批停止，保留文件和原日志", async () => {
    const { root, storage, engine } = await transaction();
    const transactionId = randomUUID();
    await writeJournal(storage, {
      root, transactionId, createdAt: new Date().toISOString(), committed: false,
      // 回滚为逆序，若边检查边写，会误删普通文件。
      entries: [indexPath, "ordinary"].map((file) => ({
        path: file, beforeHash: null, backupRef: null, desiredHash: hash, applied: false,
      })),
    });
    await expect(engine.recoverApplyJournals()).rejects.toThrow(/unsafe/i);
    expect(await fs.readFile(path.join(root, indexPath))).toEqual(bytes);
    expect(await fs.readFile(path.join(root, "ordinary"))).toEqual(bytes);
    expect(await listJournals(storage)).toMatchObject([{ transactionId, committed: false }]);
  });
});

import fs from "node:fs/promises";
import path from "node:path";
import { checkedFilePath, type SecureStorage } from "@innocenceharness/secure-storage-node";
import { sha256Bytes } from "./content-store.ts";
import { verifyDecisions } from "./turn-review-decisions.ts";
import { LIMITS, MAX_MANIFEST_BYTES, requireValid, validHash, validateCheckpoint } from "./turn-review-manifest.ts";
import { references } from "./turn-review-retention.ts";
import { sha256Hex } from "./workspace-lock.ts";

async function bytes(root: string, relative: string, limit: number) {
  const file = await checkedFilePath(root, relative);
  const info = await fs.lstat(file);
  requireValid(info.nlink === 1 && info.size <= limit);
  const data = await fs.readFile(file);
  requireValid(data.length === info.size);
  return data;
}

async function entries(root: string, name: string) {
  await checkedFilePath(root, name + "/.check");
  return (await fs.readdir(path.join(root, name))).sort();
}

/** 先固定完整清单及其所有引用。对象目录中的孤立、临时文件不属于迁移内容。 */
async function inventory(root: string, key: string, owner = key) {
  requireValid((await bytes(root, key + "/owner", 64)).toString() === owner);
  const names = await entries(root, key + "/checkpoints");
  requireValid(names.length <= LIMITS.maxSnapshots + LIMITS.maxExpired + 1);
  const snapshots = [];
  const sequences = new Set<number>();
  for (const name of names) {
    requireValid(/^[a-f0-9]{64}\.json$/.test(name));
    const input = (await bytes(root, key + "/checkpoints/" + name, MAX_MANIFEST_BYTES)).toString();
    const data = JSON.parse(input);
    requireValid(sha256Hex(data.taskId) === owner && JSON.stringify(data, null, 2) === input);
    const snapshot = validateCheckpoint(data, name.slice(0, -5), data.taskId);
    requireValid(!sequences.has(snapshot.sequence));
    sequences.add(snapshot.sequence);
    snapshots.push(snapshot);
  }
  const objects = references(snapshots);
  requireValid([...objects.values()].reduce((sum, size) => sum + size, 0) <= LIMITS.maxObjectBytes);
  const version = sha256Hex(JSON.stringify(snapshots.map((s) => [s.checkpointId, s.version])));
  return { snapshots, version, objects };
}

async function identity(directory: string) {
  const stat = await fs.lstat(directory, { bigint: true });
  requireValid(stat.isDirectory() && !stat.isSymbolicLink());
  return [stat.dev, stat.ino, stat.birthtimeNs].join("/");
}

/** 已有目标必须是同一归属的静止库。无法确认的内容不能随替换被移除。 */
async function inspectTarget(root: string, key: string, owner = key) {
  let names: string[];
  try {
    names = await entries(root, key);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
  const id = await identity(path.join(root, key));
  if (!names.length) return id;
  requireValid(names.every((n) => ["owner", "temp", "locks", "objects", "checkpoints"].includes(n)));
  for (const dir of ["temp", "locks"]) {
    if (names.includes(dir)) requireValid(!(await entries(root, key + "/" + dir)).length);
  }
  const { objects, snapshots, version } = await inventory(root, key, owner);
  for (const snapshot of snapshots) {
    await verifyDecisions(snapshot, (hash) => bytes(root, key + "/objects/" + hash, objects.get(hash)!));
  }
  for (const name of await entries(root, key + "/objects")) {
    requireValid(validHash(name) && objects.has(name));
    requireValid(sha256Bytes(await bytes(root, key + "/objects/" + name, objects.get(name)!)) === name);
  }
  return id + "/" + version;
}

type Defer = (settle: (published: boolean) => Promise<void>) => void;

/** 按会话替换而不混合新旧序号。根迁移时由外层在确认指针归属后才处置旧档。 */
export async function copyTurnReviewArchive(source: string, target: SecureStorage, key: string, defer?: Defer) {
  requireValid(validHash(key));
  const snapshot = await inventory(source, key);
  const recheck = async () => {
    requireValid((await inventory(source, key)).version === snapshot.version);
  };
  const staged = await target.createTempDir("transfer");
  const relative = path.relative(target.root, staged).split(path.sep).join("/");
  const current = target.resolve(key);
  const backup = staged + "-previous";
  let installed = false;
  try {
    await target.ensureDir(relative + "/objects");
    await target.ensureDir(relative + "/checkpoints");
    await target.writeFileAtomic(relative + "/owner", key);
    for (const [hash, size] of snapshot.objects) {
      const content = await bytes(source, key + "/objects/" + hash, size);
      requireValid(size === content.length && sha256Bytes(content) === hash);
      await target.writeFileAtomic(relative + "/objects/" + hash, content);
    }
    for (const item of snapshot.snapshots) {
      // 迁移的是原始两侧字节，不持久化中间投影。安装前还须能从副本复算已决定的区块。
      await verifyDecisions(item, (hash) => bytes(staged, "objects/" + hash, snapshot.objects.get(hash)!));
      await target.writeFileAtomic(relative + "/checkpoints/" + item.checkpointId + ".json", JSON.stringify(item, null, 2));
    }
    const existing = await inspectTarget(target.root, key);
    const incoming = await identity(staged) + "/" + snapshot.version;
    await recheck();
    if (existing) await fs.rename(current, backup);
    try {
      await fs.rename(staged, current);
      installed = true;
    } catch (error) {
      if (existing) await fs.rename(backup, current);
      throw error;
    }
    if (existing && defer) {
      // 外层明确未发布才撤回。任一侧被替换或改写时原地保留，不清理未知文件。
      defer(async (published) => {
        requireValid(await inspectTarget(target.root, relative + "-previous", key) === existing);
        requireValid(await inspectTarget(target.root, key) === incoming);
        if (published) {
          await fs.rm(backup, { recursive: true, maxRetries: 3 });
          return;
        }
        await fs.rename(current, staged);
        try {
          await fs.rename(backup, current);
        } catch (error) {
          await fs.rename(staged, current);
          throw error;
        }
        await fs.rm(staged, { recursive: true, maxRetries: 3 });
      });
    } else if (existing) await fs.rm(backup, { recursive: true, force: true, maxRetries: 3 });
  } finally {
    if (!installed) await fs.rm(staged, { recursive: true, force: true, maxRetries: 3 });
  }
  return recheck;
}

import { randomUUID } from "node:crypto";
import { constants, lstatSync, promises as fs } from "node:fs";
import path from "node:path";
import { checkedFilePath, openSecureStorage, type SecureStorage } from "@innocenceharness/secure-storage-node";
import { acquireFileLock, readProcessStartId, readTurnReviewBytes } from "@innocenceharness/task-workspace";
import { check, decode, digest, encode, manifestName, MAX_MANIFEST_BYTES, type Manifest, unavailable, UUID } from "./pendingInputStorageFormat";

const DIRECTORY = "pending-inputs";
const rootKey = (root: string) => process.platform === "win32" ? root.toLowerCase() : root;
const queues = new Map<string, { tail: Promise<void>; sessions: Map<string, Promise<void>> }>();
const opened = new Map<string, { storage: SecureStorage; dev: bigint; ino: bigint }>();
const unlocks = new Map<string, () => Promise<void>>();

export function dataDirectory(dataRoot: string): string {
  check(typeof dataRoot === "string" && path.isAbsolute(dataRoot));
  return path.resolve(dataRoot);
}

export function pending(root: string, id?: string): Promise<void> | undefined {
  const queue = queues.get(rootKey(root));
  if (!queue || id === undefined) return queue?.tail;
  const session = queue.sessions.get(id);
  const barrier = queue.sessions.get("");
  if (!session || !barrier) return session ?? barrier;
  return Promise.all([session, barrier]).then(() => {});
}

/** 每个数据根共用串行队列。在任何 await 前登记操作，双根复制同时占住两边。 */
export function enqueue<T>(roots: string[], sessionId: string, action: () => Promise<T>): Promise<T> {
  const keys = [...new Set(roots.map(rootKey))];
  const result = Promise.all(keys.map((key) => pending(key))).then(action);
  const done = result.then(() => {}, () => {});
  for (const key of keys) {
    const sessions = queues.get(key)?.sessions ?? new Map<string, Promise<void>>();
    sessions.set(sessionId, done);
    queues.set(key, { tail: done, sessions });
  }
  return result.catch(() => { throw unavailable(); }).finally(() => {
    for (const key of keys) {
      const sessions = queues.get(key)?.sessions;
      if (sessions?.get(sessionId) === done) sessions.delete(sessionId);
      if (!sessions?.size) queues.delete(key);
    }
  });
}

function directoryExists(dir: string): boolean {
  const info = lstatSync(dir, { throwIfNoEntry: false });
  if (!info) return false;
  check(info.isDirectory() && !info.isSymbolicLink());
  return true;
}

export function manifestExists(root: string, sessionId: string): boolean {
  const name = manifestName(sessionId);
  const dir = path.join(root, DIRECTORY);
  return directoryExists(root) && directoryExists(dir) && !!lstatSync(path.join(dir, name), { throwIfNoEntry: false });
}

/** 目录首次打开加固，缓存只绑定本次目录物理身份。每次取用前检查受管根及固定子目录。 */
async function open(root: string, create: boolean): Promise<SecureStorage | null> {
  const dir = path.join(root, DIRECTORY);
  if (!directoryExists(root)) {
    if (!create) return null;
    await fs.mkdir(root, { recursive: true, mode: 0o700 });
  }
  if (!directoryExists(dir) && !create) return null;
  for (const name of ["locks", "temp"]) await checkedFilePath(root, DIRECTORY + "/" + name + "/.check");
  const cached = opened.get(dir);
  if (cached) {
    const info = lstatSync(dir, { throwIfNoEntry: false, bigint: true });
    if (info && info.dev === cached.dev && info.ino === cached.ino) return cached.storage;
    opened.delete(dir);
  }
  const storage = await openSecureStorage(dir, { dirs: ["locks", "temp"] });
  const { dev, ino } = await fs.lstat(dir, { bigint: true });
  opened.set(dir, { storage, dev, ino });
  if (opened.size > 16) opened.delete(opened.keys().next().value!);
  return storage;
}

// 复用受限文件读取器。拒绝链接、超长、读取期间文件身份变化及非法编码。
async function read(storage: SecureStorage, name: string, maxBytes: number): Promise<string | null> {
  const data = await readTurnReviewBytes(storage.root, name, maxBytes);
  return data === null ? null : new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(data);
}

async function ownerExited(pid: number, start: string): Promise<boolean> {
  try {
    process.kill(pid, 0);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ESRCH";
  }
  // 只用明确可比的启动序号判断 PID 复用。无读取权限或身份格式不明时不释放。
  const current = await readProcessStartId(pid);
  const numeric = /^[1-9][0-9]{0,19}$/;
  return current !== null && numeric.test(current) && numeric.test(start) && current !== start;
}

/** 独占发布在 link 成功、临时名移除前中断。只清理已退出者同一文件的发布临时名，
 * 之后正式锁仍由通用租约逻辑再次核对持有者和令牌。其他文件始终拒绝硬链接。 */
async function recoverLeasePair(storage: SecureStorage, name: string) {
  const file = await checkedFilePath(storage.root, name);
  const info = lstatSync(file, { bigint: true, throwIfNoEntry: false });
  if (!info || info.nlink === 1n) return;
  check(info.isFile() && info.ino && info.nlink === 2n && info.size > 0n && info.size <= 4096n);
  const same = (stat: typeof info) => stat.isFile() && stat.dev === info.dev && stat.ino === info.ino &&
    stat.nlink === 2n && stat.size === info.size && stat.mtimeNs === info.mtimeNs && stat.ctimeNs === info.ctimeNs;
  const prefix = path.basename(name) + ".";
  const candidates = (await storage.listDir("locks")).filter((entry) =>
    entry.startsWith(prefix) && entry.endsWith(".tmp") && UUID.test(entry.slice(prefix.length, -4)));
  check(candidates.length === 1);
  const temp = "locks/" + candidates[0]!;
  const checked = async (relative: string) => {
    const absolute = await checkedFilePath(storage.root, relative);
    check(same(await fs.lstat(absolute, { bigint: true })));
    return absolute;
  };
  await checked(temp);
  const handle = await fs.open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const bytes = Buffer.alloc(Number(info.size));
    const contents = async () => {
      check(same(await handle.stat({ bigint: true })));
      check((await handle.read(bytes, 0, bytes.length, 0)).bytesRead === bytes.length);
      return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
    };
    const raw = await contents();
    const { pid, processStartId, taskId, routeId, leaseToken } = JSON.parse(raw);
    check(Number.isSafeInteger(pid) && pid > 0 && pid <= 2147483647 &&
      typeof processStartId === "string" && processStartId.trim() &&
      taskId === DIRECTORY && routeId === null && typeof leaseToken === "string" && UUID.test(leaseToken));
    check(JSON.stringify({ pid, processStartId, taskId, routeId, leaseToken }) === raw);
    check(await ownerExited(pid, processStartId) && await contents() === raw);
    await checked(name);
    await fs.unlink(await checked(temp));
  } finally {
    await handle.close();
  }
}

async function lock(storage: SecureStorage) {
  const key = rootKey(storage.root);
  const finish = unlocks.get(key);
  if (finish) {
    await finish();
    unlocks.delete(key);
  }
  const lease = await acquireFileLock({
    ...storage,
    async createFileExclusive(name, data) {
      await checkedFilePath(storage.root, name);
      const result = await storage.createFileExclusive(name, data);
      if (!result.created) await recoverLeasePair(storage, name);
      return result;
    },
    async readTextFile(name) {
      const raw = await read(storage, name, 4096);
      if (raw === null) throw Object.assign(unavailable(), { code: "ENOENT" });
      const value = JSON.parse(raw);
      check(Number.isSafeInteger(value.pid) && value.pid > 0 && typeof value.processStartId === "string" &&
        value.processStartId && typeof value.leaseToken === "string" && value.leaseToken);
      return raw;
    },
    async deleteFile(name) {
      await checkedFilePath(storage.root, name);
      await storage.deleteFile(name);
    },
  }, "locks", DIRECTORY, { taskId: DIRECTORY }, undefined, "reject");
  const relative = path.relative(storage.root, lease.lockPath).split(path.sep).join("/");
  const held = async () => {
    const raw = await read(storage, relative, 4096);
    if (!raw) return false;
    const current = JSON.parse(raw);
    return current.leaseToken === lease.lease.leaseToken && current.pid === lease.lease.pid &&
      current.processStartId === lease.lease.processStartId;
  };
  return {
    held,
    async release() {
      try {
        await lease.release();
        if (!await held()) return;
      } catch { /* 下次取得串行位置后再复核。 */ }
      // 原子发布已经回读确认。清理故障不能把接收回执变成失败，也不能重写用户输入。
      unlocks.set(key, async () => {
        if (await held()) {
          await checkedFilePath(storage.root, relative);
          await storage.deleteFile(relative);
          check(!await held());
        }
      });
    },
  };
}

/** 持有整个目录的独占租约时，其他写入者不可能仍在使用原子替换的临时文件。 */
async function cleanTemp(storage: SecureStorage) {
  await checkedFilePath(storage.root, "temp/.check");
  for (const name of await storage.listDir("temp")) {
    if (!name.endsWith(".tmp") || !UUID.test(name.slice(0, -4))) continue;
    const relative = "temp/" + name;
    const info = await fs.lstat(await checkedFilePath(storage.root, relative));
    check(info.isFile() && info.nlink === 1);
    await storage.deleteFile(relative);
  }
}

export interface Snapshot {
  raw: string | null;
  value: Manifest | null;
}
export interface PrivateStore {
  held(): Promise<boolean>;
  names(): Promise<string[]>;
  load(name: string): Promise<Snapshot>;
  publish(previous: Snapshot, value: Manifest, current?: () => boolean): Promise<boolean>;
  checkpoint(name: string, previous: Snapshot): Promise<(current: Snapshot) => Promise<void>>;
}

export async function withStorage<T>(
  root: string, create: boolean, action: (store: PrivateStore | null) => Promise<T>,
): Promise<T> {
  const storage = await open(root, create);
  if (!storage) return action(null);
  const lease = await lock(storage);
  let hasBackups = false;
  const contents = async (name: string) => {
    check(/^[a-f0-9]{64}\.json$/.test(name));
    await checkedFilePath(root, DIRECTORY + "/" + name);
    return read(storage, name, MAX_MANIFEST_BYTES);
  };
  try {
    await cleanTemp(storage);
    return await action({
      held: lease.held,
      async names() {
        await checkedFilePath(root, DIRECTORY + "/.check");
        const names = (await storage.listDir()).filter((name) => name !== "locks" && name !== "temp");
        check(names.every((name) => /^[a-f0-9]{64}\.json$/.test(name)));
        return names.sort();
      },
      async load(name) {
        const raw = await contents(name);
        return { raw, value: raw === null ? null : decode(name, raw) };
      },
      // 切换失败时原样撤销目标端本次发布，既不缓存所有会话正文，也不改动其他会话。
      async checkpoint(name, previous) {
        if (previous.raw === null) return async (current) => {
          check(current.raw && await lease.held() && await contents(name) === current.raw);
          await storage.deleteFile(name);
        };
        const hash = digest(previous.raw);
        const backup = "temp/" + randomUUID() + ".tmp";
        await checkedFilePath(root, DIRECTORY + "/" + backup);
        hasBackups = true;
        await storage.writeFileAtomic(backup, previous.raw);
        const saved = async () => {
          const raw = await read(storage, backup, MAX_MANIFEST_BYTES);
          check(raw && digest(raw) === hash);
          return decode(name, raw);
        };
        await saved();
        return async (current) => {
          await this.publish(current, await saved());
        };
      },
      async publish(previous, value, current) {
        const name = manifestName(value.sessionId);
        check(!previous.value || previous.value.sessionId === value.sessionId);
        const raw = encode(value);
        const canceled = unavailable();
        let authorized = false;
        await checkedFilePath(root, DIRECTORY + "/temp/.check");
        try {
          await storage.writeFileAtomic(name, raw, async () => {
            await checkedFilePath(root, DIRECTORY + "/temp/.check");
            check(await lease.held() && await contents(name) === previous.raw);
            if (current && current() !== true) throw canceled;
            authorized = true;
          });
        } catch (error) {
          if (error === canceled) return false;
          // 原子替换可能成功而回执丢失。仅在确认已过发布门且仍持有原租约时核对原字节。
          check(authorized && await lease.held());
        }
        check(await contents(name) === raw);
        return true;
      },
    });
  } finally {
    if (hasBackups && await lease.held().catch(() => false)) await cleanTemp(storage).catch(() => {});
    await lease.release();
  }
}

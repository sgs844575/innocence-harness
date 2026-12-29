import fs from "node:fs/promises";
import path from "node:path";
import { checkedFilePath, type SecureStorage } from "@innocenceharness/secure-storage-node";
import { acquireFileLock } from "./workspace-lock.ts";
import { LIMITS, MAX_MANIFEST_BYTES, requireValid } from "./turn-review-manifest.ts";

/** 受管根由宿主负责，目录内仍逐段核对，不经链接读写、删除或跟随特殊文件。 */
export function checkedReviewStorage(storage: SecureStorage): SecureStorage {
  async function regular(relative: string, limit: number) {
    const file = await checkedFilePath(storage.root, relative);
    try {
      const info = await fs.lstat(file);
      requireValid(info.isFile() && info.nlink === 1 && info.size <= limit);
      return info;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      return null;
    }
  }

  const directory = (name: string) => checkedFilePath(storage.root, name + "/.entry");
  return {
    ...storage,
    async listDir(name) {
      if (name) await directory(name);
      try {
        const entries = await storage.listDir(name);
        if (name === "checkpoints") {
          requireValid(entries.length <= LIMITS.maxSnapshots + LIMITS.maxExpired + 1);
          requireValid(entries.every((entry) => /^[0-9a-f]{64}\.json$/.test(entry)));
        }
        return entries;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
        throw error;
      }
    },
    async fileExists(relative) {
      return (await regular(relative, LIMITS.maxFileBytes)) !== null;
    },
    async readFile(relative) {
      const info = await regular(relative, LIMITS.maxFileBytes);
      requireValid(info);
      const data = await storage.readFile(relative);
      requireValid(info.size === data.byteLength);
      return data;
    },
    async readTextFile(relative) {
      const checkpoint = relative.startsWith("checkpoints/");
      const info = await regular(relative, checkpoint ? MAX_MANIFEST_BYTES : 4096);
      if (!info) throw Object.assign(new Error("Missing private file"), { code: "ENOENT" });
      const raw = await storage.readTextFile(relative);
      requireValid(info.size === Buffer.byteLength(raw));
      if (checkpoint) {
        // 检查点存储以固定格式原子写入。重序列化检查拒绝重复键或非规范化的残缺文件。
        const value: unknown = JSON.parse(raw);
        requireValid(value && typeof value === "object" && JSON.stringify(value, null, 2) === raw);
      }
      return raw;
    },
    async writeFileAtomic(relative, content, beforePublish) {
      const limit = relative.startsWith("checkpoints/") ? MAX_MANIFEST_BYTES : LIMITS.maxFileBytes;
      requireValid(Buffer.byteLength(content) <= limit);
      await regular(relative, limit);
      await directory("temp");
      return storage.writeFileAtomic(relative, content, beforePublish);
    },
    async createFileExclusive(relative, content) {
      await checkedFilePath(storage.root, relative);
      return storage.createFileExclusive(relative, content);
    },
    async deleteFile(relative) {
      if (await regular(relative, LIMITS.maxFileBytes)) {
        await storage.deleteFile(relative);
        if (!relative.startsWith("locks/")) requireValid(!await regular(relative, LIMITS.maxFileBytes));
      }
    },
  };
}

const mutations = new Map<string, Promise<void>>();

/** 跨进程遇忙拒绝。身份字段异常的锁也不能当作陈旧租约抢占。 */
function publicationLease(storage: SecureStorage) {
  return acquireFileLock({
    ...storage,
    async readTextFile(relative) {
      const text = await storage.readTextFile(relative);
      const held = JSON.parse(text);
      requireValid(Number.isSafeInteger(held.pid) && held.pid > 0 && typeof held.leaseToken === "string" &&
        held.leaseToken && typeof held.processStartId === "string" && held.processStartId);
      return text;
    },
  }, "locks", "turn-review", { taskId: "turn-review" }, undefined, "reject");
}

/** 同一会话内顺序发布，多个进程复用文件租约。回收不能与仍在写对象的提交交错。 */
export async function mutate<T>(storage: SecureStorage, action: () => Promise<T>): Promise<T> {
  const previous = mutations.get(storage.root) ?? Promise.resolve();
  const pending = previous.then(async () => {
    const lease = await publicationLease(storage);
    try {
      return await action();
    } finally {
      await lease.release();
      // 通用租约释放为尽力清理。若本次令牌仍留在磁盘上，向上层报告结果未能完整确认。
      const relative = path.relative(storage.root, lease.lockPath).split(path.sep).join("/");
      const held = await storage.readTextFile(relative).catch((error) => {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
        throw error;
      });
      if (held !== null) requireValid(JSON.parse(held).leaseToken !== lease.lease.leaseToken);
    }
  });
  const finished = pending.then(() => {}, () => {});
  mutations.set(storage.root, finished);
  try {
    return await pending;
  } finally {
    if (mutations.get(storage.root) === finished) mutations.delete(storage.root);
  }
}

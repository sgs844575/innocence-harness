import { createHash } from "node:crypto";
import { existsSync, lstatSync, promises as fs } from "node:fs";
import path from "node:path";
import { checkedFilePath, openSecureStorage } from "@innocenceharness/secure-storage-node";
import {
  createTurnReviewStore, type StoredTurnReview, type TurnReviewRecord, type TurnReviewStore,
} from "@innocenceharness/task-workspace";
import { sessionTurnId } from "./sessionTurnIdentity";
import type { ChatMessage } from "../shared/ipc";

type Opened = { store: TurnReviewStore; dev: number; ino: number };

/** 只接受可信数据根，外部会话 ID 只参与摘要，不用作目录名。 */
export function turnReviewDirectory(dataRoot: string, sessionId: string): string {
  return path.join(dataRoot, "turn-review", createHash("sha256").update(sessionId).digest("hex"));
}

const identity = (sessionId: string, turnId: string) => ({ sessionId, turnId, routeId: "main" });

/** 每会话独占内容和清单。先提交转录，之后的重发回收和分叉复制按会话排队。 */
export class TurnReviewArchive {
  private readonly opened = new Map<string, Opened>();
  private readonly pending = new Map<string, Promise<void>>();

  constructor(private readonly dataRoot: string) {}

  private open(sessionId: string, create: true): Promise<TurnReviewStore>;
  private open(sessionId: string, create: false): Promise<TurnReviewStore | null>;
  private async open(sessionId: string, create: boolean): Promise<TurnReviewStore | null> {
    const dir = turnReviewDirectory(this.dataRoot, sessionId);
    if (!create && !existsSync(dir)) return null;
    const prefix = "turn-review/" + path.basename(dir);
    // 首次加固权限之前也要检查目录，避免跟随被替换的父级链接。
    for (const sub of ["objects", "checkpoints", "temp", "locks"]) {
      await checkedFilePath(this.dataRoot, prefix + "/" + sub + "/.check");
    }
    const cached = this.opened.get(sessionId);
    if (cached) {
      const stat = await fs.lstat(dir).catch(() => null);
      if (stat && stat.dev === cached.dev && stat.ino === cached.ino) return cached.store;
      this.opened.delete(sessionId);
    }
    const storage = await openSecureStorage(dir, { dirs: ["objects", "checkpoints", "temp", "locks"] });
    const { dev, ino } = await fs.lstat(dir);
    const store = createTurnReviewStore(storage);
    this.opened.set(sessionId, { store, dev, ino });
    if (this.opened.size > 32) this.opened.delete(this.opened.keys().next().value!);
    return store;
  }

  /** 在调用时登记相关会话，避免分叉读到已重发的记录，或删除后被迟到的副本重新创建。 */
  private enqueue<T>(ids: string[], action: () => Promise<T>): Promise<T> {
    const result = Promise.all(ids.map((id) => this.pending.get(id))).then(action);
    const done = result.then(() => {}, () => {});
    for (const id of ids) this.pending.set(id, done);
    void done.then(() => {
      for (const id of ids) if (this.pending.get(id) === done) this.pending.delete(id);
    });
    return result;
  }

  async settled(sessionId: string): Promise<void> {
    await this.pending.get(sessionId);
  }

  save(record: TurnReviewRecord): Promise<void> {
    return this.enqueue([record.sessionId], async () => {
      const store = await this.open(record.sessionId, true);
      await store.save(record);
    });
  }

  read<T>(
    sessionId: string, turnId: string,
    project: (record: StoredTurnReview, store: TurnReviewStore) => Promise<T>,
  ): Promise<T | null> {
    return this.enqueue([sessionId], async () => {
      const store = await this.open(sessionId, false);
      if (!store) return null;
      const record = await store.get(identity(sessionId, turnId));
      return record ? project(record, store) : null;
    });
  }

  fork(parent: string, child: string, turns: ReadonlyMap<string, string>, parentRoot?: string): Promise<void> {
    if (!turns.size) return Promise.resolve();
    return this.enqueue([parent, child], async () => {
      const source = await this.open(parent, false);
      if (!source) return;
      let target: TurnReviewStore | null = null;
      for (const [from, to] of [...turns].slice(-100)) {
        let root = parentRoot;
        let snapshot: TurnReviewRecord;
        try {
          const record = await source.get(identity(parent, from));
          if (!record) continue;
          root = record.workspaceRoot;
          const files = [];
          for (const file of record.files) {
            files.push({
              path: file.path, sources: file.sources,
              before: file.beforeHash === null ? null : await source.content(file.beforeHash),
              after: file.afterHash === null ? null : await source.content(file.afterHash),
            });
          }
          snapshot = { ...identity(child, to), workspaceRoot: root, issues: record.issues, files };
        } catch {
          // 旧记录损坏不能截断后续历史。不复制残缺字节，只有可信的原工作区可登记故障。
          if (!root || !path.isAbsolute(root)) continue;
          snapshot = { ...identity(child, to), workspaceRoot: root, issues: ["storage"], files: [] };
        }
        target ??= await this.open(child, true);
        await target.save(snapshot);
      }
    });
  }

  forget(sessionId: string, messages: readonly ChatMessage[]): Promise<void> {
    const ids = messages.flatMap((message) => {
      const id = sessionTurnId(message);
      return id ? [identity(sessionId, id)] : [];
    });
    if (!ids.length) return Promise.resolve();
    return this.enqueue([sessionId], async () => (await this.open(sessionId, false))?.remove(ids));
  }

  drop(sessionId: string): Promise<void> | undefined {
    const dir = turnReviewDirectory(this.dataRoot, sessionId);
    if (!this.pending.has(sessionId) && !lstatSync(dir, { throwIfNoEntry: false })) {
      this.opened.delete(sessionId);
      return undefined;
    }
    return this.enqueue([sessionId], async () => {
      this.opened.delete(sessionId);
      if (!lstatSync(dir, { throwIfNoEntry: false })) return;
      const owner = await checkedFilePath(this.dataRoot, "turn-review/" + path.basename(dir) + "/owner");
      const marker = lstatSync(owner, { throwIfNoEntry: false });
      if (!marker) {
        // 上次可能已删除归属标记，仅允许系统移除空目录，非空时保留待处理标记。
        return fs.rmdir(dir);
      }
      if (marker.size !== 64 || await fs.readFile(owner, "utf8") !== path.basename(dir)) {
        throw new Error("Invalid review owner");
      }
      // 归属标记最后删除。中途文件被占用时，重启仍能核实身份并继续清理。
      for (const name of await fs.readdir(dir)) {
        if (name !== "owner") await fs.rm(path.join(dir, name), {
          recursive: true, force: true, maxRetries: 3, retryDelay: 100,
        });
      }
      await fs.unlink(owner);
      await fs.rmdir(dir);
    });
  }
}

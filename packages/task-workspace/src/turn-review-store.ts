import type { SecureStorage } from "@innocenceharness/secure-storage-node";
import { createCheckpointStore } from "./checkpoint-store.ts";
import { createContentStore, sha256Bytes } from "./content-store.ts";
import { looksBinary } from "./scanner.ts";
import { sha256Hex } from "./workspace-lock.ts";
import {
  checkpointKey, checkId, expire, limitsOf, prepare, publicReview, requireValid, rootOf,
  validHash, validateCheckpoint, type ReviewCheckpoint,
} from "./turn-review-manifest.ts";
import { checkedReviewStorage, mutate } from "./turn-review-storage.ts";
import { references, retentionPlan } from "./turn-review-retention.ts";
import { restoreTurn } from "./turn-review-restore.ts";
import { decideTurn, verifyDecisions, type ReviewPorts } from "./turn-review-decisions.ts";
import type { TurnReviewIdentity, TurnReviewLimits, TurnReviewStore } from "./turn-review-types.ts";

async function guarded<T>(action: () => Promise<T>): Promise<T> {
  try {
    return await action();
  } catch {
    // 底层异常可能包含本机路径、清单或文件内容。
    throw new Error("Turn review storage unavailable");
  }
}

/** 每个会话独占一个已加固的目录，内容和检查点均不进入任务注册表。 */
export function createTurnReviewStore(privateRoot: SecureStorage, options: Partial<TurnReviewLimits> = {}): TurnReviewStore {
  const storage = checkedReviewStorage(privateRoot);
  const objects = createContentStore(storage);
  const checkpoints = createCheckpointStore(storage);
  const limits = limitsOf(options);

  async function ownedBy(sessionId: string, create = false): Promise<boolean> {
    checkId(sessionId);
    const expected = sha256Hex(sessionId);
    if (!(await storage.fileExists("owner"))) {
      if (!create) return false;
      requireValid(!(await checkpoints.list()).length && !(await storage.listDir("objects")).length);
      await storage.createFileExclusive("owner", expected);
    }
    const owner = await storage.readTextFile("owner");
    requireValid(validHash(owner));
    return owner === expected;
  }

  async function load(id: string, sessionId: string) {
    const raw = await checkpoints.read(id);
    return raw && validateCheckpoint(raw, id, sessionId);
  }

  async function inventory(sessionId: string) {
    const ids = await checkpoints.list();
    const snapshots = await Promise.all(ids.map(async (id) => {
      const snapshot = await load(id, sessionId);
      requireValid(snapshot);
      return snapshot;
    }));
    requireValid(new Set(snapshots.map((snapshot) => snapshot.sequence)).size === snapshots.length);
    references(snapshots);
    return snapshots;
  }

  async function content(hash: string): Promise<Uint8Array> {
    requireValid(validHash(hash));
    const bytes = await objects.get(hash);
    requireValid(sha256Bytes(bytes) === hash);
    return bytes;
  }

  async function verify(snapshot: ReviewCheckpoint) {
    const values = new Map<string, Uint8Array>();
    for (const [hash, size] of references([snapshot])) {
      const data = await content(hash);
      requireValid(data.byteLength === size);
      values.set(hash, data);
    }
    for (const file of snapshot.files) {
      requireValid(file.binary === (file.hash ? looksBinary(values.get(file.hash)!) : false));
    }
    await verifyDecisions(snapshot, async (hash) => values.get(hash)!);
  }

  async function verified(identity: TurnReviewIdentity, root?: string) {
    const { sessionId } = identity;
    const id = checkpointKey(identity);
    if (!(await ownedBy(sessionId))) return null;
    const snapshot = await load(id, sessionId);
    if (!snapshot || (root !== undefined && snapshot.workspaceRoot !== root)) return null;
    await verify(snapshot);
    return snapshot;
  }

  async function lookup(identity: TurnReviewIdentity, root?: string) {
    const snapshot = await verified(identity, root);
    return snapshot && publicReview(snapshot);
  }

  async function publish(snapshot: ReviewCheckpoint, beforePublish?: () => Promise<void>) {
    await checkpoints.write(snapshot, beforePublish);
    const saved = await load(snapshot.checkpointId, snapshot.taskId);
    requireValid(saved?.version === snapshot.version);
  }

  async function collect(sessionId: string, keep?: ReadonlySet<string>) {
    const candidates = (await storage.listDir("objects")).filter((hash) => validHash(hash) && !keep?.has(hash));
    if (!candidates.length) return;
    // 以磁盘上最终可见的全部清单为准。不能仅凭写入前计划删除的集合判定孤立。
    const current = references(await inventory(sessionId));
    let complete = true;
    for (const hash of candidates) {
      if (current.has(hash)) continue;
      try {
        // 未决临时文件、外来文件、损坏对象均不能据此删除。
        await content(hash);
        await storage.deleteFile("objects/" + hash);
        requireValid(!await storage.fileExists("objects/" + hash));
      } catch {
        // 某个无法核实或被占用的对象不能阻断其他孤立对象的回收。
        complete = false;
      }
    }
    requireValid(complete);
  }

  async function trim(sessionId: string, snapshots: ReviewCheckpoint[]) {
    const { keep, drop, replace } = retentionPlan(snapshots, limits);
    const retired = new Set([...drop, ...replace].map((snapshot) => snapshot.checkpointId));
    for (const snapshot of snapshots) if (retired.has(snapshot.checkpointId)) await verify(snapshot);
    for (const snapshot of replace) await publish(snapshot);
    for (const snapshot of drop) await storage.deleteFile("checkpoints/" + snapshot.checkpointId + ".json");
    await collect(sessionId, keep);
  }

  function remove(sessionId: string, selected?: Set<string>) {
    return mutate(storage, async () => {
      if (!(await storage.fileExists("owner"))) return;
      requireValid(await ownedBy(sessionId));
      const snapshots = await inventory(sessionId);
      const targets = snapshots.filter((item) => !selected || selected.has(item.checkpointId));
      for (const snapshot of targets) await verify(snapshot);
      for (const snapshot of targets) await storage.deleteFile("checkpoints/" + snapshot.checkpointId + ".json");
      if (targets.length || !selected) await collect(sessionId);
    });
  }

  const ports: ReviewPorts = {
    read: (scope) => verified(scope, rootOf(scope.workspaceRoot)), publish, content,
  };
  return {
    get: (identity) => guarded(() => lookup(identity)),
    read: (scope) => guarded(() => lookup(scope, rootOf(scope.workspaceRoot))),
    restore: (input) => restoreTurn(storage, input, ports),
    decide: (input) => decideTurn(storage, input, ports),
    content: (hash) => guarded(() => content(hash)),
    save: (record) => guarded(() => {
      // 在首次异步操作前复制调用方提供的可变字节及身份。
      const prepared = prepare(record, limits);
      const { sessionId } = record;
      return mutate(storage, async () => {
        requireValid(await ownedBy(sessionId, true));
        let snapshots = await inventory(sessionId);
        const pending = retentionPlan(snapshots, limits);
        if (pending.drop.length || pending.replace.length) {
          await trim(sessionId, snapshots);
          snapshots = await inventory(sessionId);
        } else {
          // 上次提交可能在替换清单后中断。处理完残留对象才允许继续占用空间。
          await collect(sessionId, pending.keep);
        }
        const prior = snapshots.find((item) => item.checkpointId === prepared.id);
        const sequence = prior?.sequence ?? 1 + Math.max(0, ...snapshots.map((item) => item.sequence));
        requireValid(Number.isSafeInteger(sequence));
        let snapshot = prepared.snapshot(sequence);
        let bytes = 0;
        for (const data of prepared.objects.values()) bytes += data.byteLength;
        if (bytes > limits.maxObjectBytes) snapshot = expire(snapshot);
        if (prior) {
          requireValid(prior.version === snapshot.version);
          await verify(prior);
        } else {
          const existing = references(snapshots);
          references([...snapshots, snapshot]);
          try {
            if (!snapshot.expired) {
              for (const [hash, data] of prepared.objects) {
                if (!existing.has(hash)) requireValid((await objects.put(data)).key === hash);
                requireValid(Buffer.compare(await content(hash), data) === 0);
              }
            }
            // 对象完整可读之后才安装唯一清单，历史身份不得用于覆盖早前的记录。
            await publish(snapshot);
          } catch (error) {
            // 原子替换已生效但回执失败时也必须保留新清单引用的对象。
            await collect(sessionId);
            throw error;
          }
          snapshots.push(snapshot);
        }
        await trim(sessionId, snapshots);
      });
    }),
    remove: (identities) => guarded(async () => {
      if (!identities.length) return;
      const sessionId = identities[0].sessionId;
      requireValid(identities.every((item) => item.sessionId === sessionId));
      await remove(sessionId, new Set(identities.map(checkpointKey)));
    }),
    clear: (sessionId) => guarded(() => remove(sessionId)),
  };
}

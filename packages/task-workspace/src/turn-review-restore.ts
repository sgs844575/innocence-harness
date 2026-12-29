import type { SecureStorage } from "@innocenceharness/secure-storage-node";
import type { TaskApplyConflict, TaskApplyJournalHook } from "@innocenceharness/task-core";
import { sha256Bytes } from "./content-store.ts";
import {
  LIMITS, requireValid, restorationState, validHash, type ReviewCheckpoint, type ReviewEntry,
} from "./turn-review-manifest.ts";
import { restoreGuard, workspaceGuard } from "./turn-review-restore-files.ts";
import { mutate } from "./turn-review-storage.ts";
import type { TurnRestoreInput, TurnRestoreOutcome, TurnReviewScope } from "./turn-review-types.ts";

interface RestorePorts {
  read(scope: TurnReviewScope): Promise<ReviewCheckpoint | null>;
  publish(snapshot: ReviewCheckpoint): Promise<void>;
  content(hash: string): Promise<Uint8Array>;
}

/** 轮末对象本身就是这次事务的备份。先核对精确字节，不能用同名对象的存在代替验证。 */
function restoreJournal(
  root: string, files: readonly ReviewEntry[], ports: RestorePorts, verifyPending: () => Promise<boolean>,
) {
  const backups = new Set<string>();
  const touched = new Set<string>();
  let transaction: string | undefined;
  let completed = false;
  const hook: TaskApplyJournalHook = {
    async backup(name, data) {
      const file = files.find((item) => item.path === name);
      requireValid(file?.afterHash && file.afterHash === sha256Bytes(data));
      requireValid(Buffer.compare(await ports.content(file.afterHash), data) === 0);
      backups.add(name);
      return file.afterHash;
    },
    async write(record) {
      // 整组未决标记已随清单持久化。逐项回执只用来证实进度，不能独自证明回滚完成。
      requireValid(record.root === root && record.transactionId && record.entries.length <= files.length);
      for (const [index, entry] of record.entries.entries()) {
        const file = files[index];
        requireValid(entry.path === file.path && entry.beforeHash === file.afterHash && entry.backupRef === file.afterHash &&
          entry.desiredHash === file.hash && (file.afterHash === null || backups.has(file.path)));
        if (entry.applied) touched.add(file.path);
      }
      if (transaction === undefined) {
        requireValid(!record.committed && record.entries.length === files.length && touched.size === 0);
        requireValid(await verifyPending());
        transaction = record.transactionId;
      } else {
        requireValid(record.transactionId === transaction);
        completed = record.committed && record.entries.length === files.length &&
          record.entries.every((item) => item.applied);
      }
    },
  };
  return { hook, touched, completed: () => completed };
}

async function authorized(authorize: TurnRestoreInput["authorize"]): Promise<boolean> {
  try {
    return typeof authorize === "function" && await authorize() === true;
  } catch {
    return false;
  }
}

async function restoreLocked(
  input: TurnRestoreInput, privateRoot: string, ports: RestorePorts,
): Promise<TurnRestoreOutcome> {
  const { scope, paths, version } = input;
  const selected = new Set(paths);
  if (scope.routeId !== "main" || scope.turnId.startsWith("fork_") || !validHash(version) ||
      !paths.length || paths.length !== selected.size) return "stale";
  const original = await ports.read(scope);
  if (!original || original.version !== version || original.expired ||
      original.issues.some((issue) => issue === "interrupted" || issue === "limit" || issue === "storage")) return "stale";
  if (original.files.some((file) => file.restoration === "uncertain")) return "uncertain";
  const files: ReviewEntry[] = [];
  for (const name of selected) {
    const file = original.files.find((item) => item.path === name);
    if (!file || file.restoration) return "stale";
    files.push(file);
  }
  const root = original.workspaceRoot;
  const matches = await workspaceGuard(root, files, privateRoot).catch(() => null);
  if (!matches) return "conflict";
  if (!await authorized(input.authorize)) return "denied";
  if ((await ports.read(scope))?.version !== version) return "stale";
  if (!await matches("end")) return "conflict";

  const pending = restorationState(original, selected, "uncertain");
  const isPending = async () => (await ports.read(scope))?.version === pending.version;
  const journal = restoreJournal(root, files, ports, async () => await isPending() && await matches("end"));
  const available = new Set(files.map((file) => file.hash).filter(validHash));
  let conflicts: TaskApplyConflict[] = [];
  let success = false;
  try {
    // 先持久化完整选择集与两侧哈希，再允许端口碰工作区。崩溃后只读保留，禁止自动重试。
    await ports.publish(pending);
    if (!await matches("end")) {
      if (!await isPending()) return "uncertain";
      await ports.publish(original);
      return "conflict";
    }
    const result = await input.apply({
      mode: "baseline",
      root,
      guard: restoreGuard(root, files, journal.touched),
      files: files.map(({ path, hash, afterHash }) => ({ path, expectedHash: afterHash, restoreHash: hash })),
      readContent: (hash) => {
        requireValid(available.has(hash));
        return ports.content(hash);
      },
      journal: journal.hook,
    });
    if (!result.applied.length) conflicts = result.conflicts;
    success = journal.completed() && !result.conflicts.length && result.applied.length === paths.length &&
      paths.every((name) => result.applied.includes(name));
  } catch {
    // 写入器会尝试回滚；不能从异常内容推断是否已经动过工作区。
  }

  try {
    const current = await ports.read(scope);
    if (current?.version === version && !success && await matches("end")) return "failed";
    if (current?.version !== pending.version) return "uncertain";
    if (success) {
      if (!await matches("original")) return "uncertain";
      await ports.publish(restorationState(original, selected, "restored"));
      return "applied";
    }
    if (!await matches("end", { conflicts, touched: journal.touched })) return "uncertain";
    await ports.publish(original);
    return conflicts.length ? "conflict" : "failed";
  } catch {
    // 提交回执不完整或备份、日志损坏时不能向界面报告成功。
    return "uncertain";
  }
}

export async function restoreTurn(
  storage: SecureStorage, input: TurnRestoreInput, ports: RestorePorts,
): Promise<TurnRestoreOutcome> {
  let outcome: TurnRestoreOutcome | undefined;
  try {
    if (!Array.isArray(input.paths) || input.paths.length > LIMITS.maxFiles) return "stale";
    const { sessionId, routeId, turnId, workspaceRoot } = input.scope;
    const request = {
      scope: { sessionId, routeId, turnId, workspaceRoot }, version: input.version, paths: [...input.paths],
      authorize: input.authorize, apply: input.apply,
    };
    return await mutate(storage, async () => {
      outcome = await restoreLocked(request, storage.root, ports);
      return outcome;
    });
  } catch {
    return outcome === "applied" ? "uncertain" : outcome ?? "failed";
  }
}

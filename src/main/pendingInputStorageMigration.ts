import path from "node:path";
import { deletedSessionIds } from "./sessionDeletion";
import { makeApproval } from "./pendingApprovalFormat";
import { LiveApprovals } from "./pendingApprovalStorage";
import { dataDirectory, enqueue, withStorage, type PrivateStore, type Snapshot } from "./pendingInputStorage";
import { check, deliverable, digest, encode, makeRecord, manifestName, type Manifest } from "./pendingInputStorageFormat";

const deletionKeys = (root: string) => new Set(deletedSessionIds(root).map(manifestName).sort());
const signature = ({ raw }: Snapshot) => raw === null ? null : digest(raw);
const hash = (value: Manifest) => digest(encode(value));
const clear = (value: Manifest): Manifest => ({ ...value, revision: value.revision + 1, records: [] });
const retire = (value: Manifest): Manifest => value.records.some((item) => deliverable(value, item))
  ? { ...value, retiredThrough: value.lastOrder } : value;

/** 比较业务变化时忽略本根的迁出标记。禁止旧根跨越已认领、已移除或已失效的版本。 */
function checkAdvance(previous: Manifest, next: Manifest) {
  check(previous.sessionId === next.sessionId && previous.sessionCreatedAt === next.sessionCreatedAt);
  if (previous.revision === next.revision) {
    check(previous.lastOrder === next.lastOrder && previous.records.length === next.records.length &&
      previous.records.every((entry, i) => entry.version === next.records[i]!.version));
    return;
  }
  check(previous.revision < next.revision && previous.lastOrder <= next.lastOrder);
  for (const item of next.records) {
    if (item.order > previous.lastOrder) continue;
    const old = previous.records.find((entry) => entry.order === item.order);
    check(old && old.id === item.id && old.kind === item.kind);
    if (old.version === item.version) continue;
    check(old.state === "waiting");
    if (old.kind === "approval") {
      check(item.kind === "approval");
      check(item.state !== "waiting" || (!old.suspended && item.suspended));
      check(item.state !== "claimed" || !old.suspended || old.proof);
      check(makeApproval({ ...old, state: item.state, suspended: item.suspended }).version === item.version);
    } else {
      check(item.kind !== "approval" && item.state !== "waiting");
      check(makeRecord({ ...old, state: item.state, targetTurnId: item.targetTurnId }).version === item.version);
    }
  }
}

function destination(previous: Manifest | null, next: Manifest): Manifest {
  if (!previous) return next;
  checkAdvance(previous, next);
  // 重复同向复制时保留目标已拥有的资格。两边都无资格的项不能借第三个根复活。
  let active = false;
  let retiredThrough;
  for (const item of next.records) {
    if (item.state !== "waiting") continue;
    const owned = previous.records.some((old) => old.version === item.version && deliverable(previous, old));
    if (owned || deliverable(next, item)) active = true;
    else {
      check(!active);
      retiredThrough = item.order;
    }
  }
  return { ...next, retiredThrough };
}

interface Plan {
  name: string;
  sessionId: string;
  original: string | null;
  sealed: string | null;
  before?: number;
  previous: string | null;
  expected: string;
  after?: number;
  undo?: (current: Snapshot) => Promise<void>;
}

/** 分阶段只保留核验依据，清单正文逐会话读取。已提交删除的记录不读原文。 */
async function plan(source: PrivateStore, target: PrivateStore, name: string, removed: boolean): Promise<Plan | null> {
  const previous = await target.load(name);
  if (removed) {
    if (!previous.value?.records.length) return null;
    return {
      name, sessionId: previous.value.sessionId, original: null, sealed: null,
      previous: signature(previous), expected: hash(clear(previous.value)),
    };
  }
  const current = await source.load(name);
  check(current.value);
  const next = destination(previous.value, current.value);
  return {
    name, sessionId: current.value.sessionId, original: signature(current),
    sealed: hash(retire(current.value)), before: current.value.retiredThrough,
    previous: signature(previous), expected: hash(next), after: next.retiredThrough,
  };
}

async function apply(source: PrivateStore, target: PrivateStore, item: Plan) {
  const previous = await target.load(item.name);
  check(signature(previous) === item.previous);
  if (item.previous !== item.expected) item.undo = await target.checkpoint(item.name, previous);
  if (!item.original) {
    check(previous.value);
    await target.publish(previous, clear(previous.value));
    return;
  }
  const current = await source.load(item.name);
  check(current.value && signature(current) === item.original);
  // 任一原子替换后突然退出也不能双投。先在旧根撤销资格，再开通新根。
  if (item.original !== item.sealed) await source.publish(current, retire(current.value));
  if (item.undo) {
    check(await source.held());
    await target.publish(previous, { ...current.value, retiredThrough: item.after });
  }
}

async function restore(source: PrivateStore, target: PrivateStore, item: Plan) {
  let previous = await target.load(item.name);
  if (signature(previous) !== item.previous) {
    check(item.undo && signature(previous) === item.expected);
    await item.undo(previous);
    previous = await target.load(item.name);
    check(signature(previous) === item.previous);
  }
  if (item.original === item.sealed) return;
  const current = await source.load(item.name);
  if (signature(current) === item.original) return;
  check(current.value && signature(current) === item.sealed);
  const restored = { ...current.value, retiredThrough: item.before };
  check(hash(restored) === item.original && await target.held());
  const old = previous.value;
  if (old) check(!old.records.some((row) => deliverable(old, row) &&
    restored.records.some((entry) => entry.id === row.id && deliverable(restored, entry))));
  await source.publish(current, restored);
}

async function transfer(
  source: PrivateStore, target: PrivateStore, from: string, to: string,
  commit?: () => void, copyContents?: () => Promise<void>,
) {
  const removed = deletionKeys(from);
  const blocked = deletionKeys(to);
  const names = await source.names();
  const plans: Plan[] = [];
  for (const name of new Set([...names, ...removed])) {
    check(removed.has(name) || !blocked.has(name));
    const item = await plan(source, target, name, removed.has(name));
    if (item) plans.push(item);
  }
  // 旧根回落时目标可能已收录本次输入。发现目标更新必须停在覆盖同名转录之前。
  await copyContents?.();
  check(await source.held() && await target.held());
  const started = [];
  try {
    for (const item of plans) {
      started.push(item);
      await apply(source, target, item);
    }
    for (const { name, sealed, expected } of plans) {
      check(signature(await target.load(name)) === expected);
      if (sealed) check(signature(await source.load(name)) === sealed);
    }
    check(JSON.stringify(names) === JSON.stringify(await source.names()));
    check(await source.held() && await target.held());
    check(JSON.stringify([...removed]) === JSON.stringify([...deletionKeys(from)]));
    check(JSON.stringify([...blocked]) === JSON.stringify([...deletionKeys(to)]));
    commit?.();
  } catch (error) {
    // 仅在证实目标已撤销后恢复该项源资格。部分撤销失败时其余会话仍应尝试恢复。
    for (const item of started.reverse()) await restore(source, target, item).catch(() => {});
    throw error;
  }
  LiveApprovals.revoke(from);
  // 迁回旧根也不能重新使用该根上次运行时留下的实时审批。独有会话保持原样。
  for (const item of plans) if (item.previous !== item.expected) LiveApprovals.revoke(to, item.sessionId);
}

/** 持有两边租约直到同步提交指针。回调只在确定未切换时抛错；省略时直接移交。 */
export async function copyPendingInputStore(
  sourceDataRoot: string, targetDataRoot: string, commit?: () => void, copyContents?: () => Promise<void>,
): Promise<void> {
  const from = dataDirectory(sourceDataRoot);
  const to = dataDirectory(targetDataRoot);
  return enqueue([from, to], "", () => withStorage(from, false, async (source) => {
    if (!source || !path.relative(from, to)) {
      if (!source) await copyContents?.();
      commit?.();
      return;
    }
    await withStorage(to, true, async (target) => {
      check(target);
      await transfer(source, target, from, to, commit, copyContents);
    });
  }));
}

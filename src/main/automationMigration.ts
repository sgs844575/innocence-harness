import fs from "node:fs";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { decodeAutomationDocument } from "./automationStore";
import { openAutomationFile, replaceAutomationFile, type AutomationVersion } from "./automationStoreFile";
import { newAutomationOwner, readAutomationOwner, writeAutomationOwner, type AutomationOwner } from "./automationOwnership";

function check(ok: unknown): asserts ok {
  if (!ok) throw new Error("Automation transfer unavailable");
}

function inspect(root: string) {
  const file = path.join(root, "automations.json");
  const owner = readAutomationOwner(file);
  const { text, version } = openAutomationFile(file);
  const document = text === undefined ? undefined : decodeAutomationDocument(text);
  const revision = document?.version === 2 ? document.revision : 0;
  check(!document?.definitions.some((item) => item.history?.some((row) => row.endedAt === undefined)));
  return { file, text, document, version, revision, owner };
}
type Snapshot = ReturnType<typeof inspect>;

function same(a: AutomationVersion, b: AutomationVersion) {
  if (!a.stamp || !b.stamp) return !a.stamp && !b.stamp;
  return a.stamp.digest === b.stamp.digest && a.stamp.file.dev === b.stamp.file.dev &&
    a.stamp.file.ino === b.stamp.file.ino && a.stamp.file.ctimeNs === b.stamp.file.ctimeNs;
}

function verify(snapshot: Snapshot) {
  check(same(snapshot.version, openAutomationFile(snapshot.file).version));
  check(same(snapshot.owner.version, readAutomationOwner(snapshot.file).version));
}

/** 只向空位置或同一迁移链的旧副本写入。目标更靠前时绝不先覆盖同名转录。 */
function canTransfer(from: Snapshot, to: Snapshot, owner: AutomationOwner) {
  check(!owner.retired && Number.isSafeInteger(owner.generation + 1));
  if (!to.document) {
    check(!to.owner.value?.retired);
    return;
  }
  const old = to.owner.value;
  check(from.document && old?.retired && old.chain === owner.chain && old.generation < owner.generation);
  check(old.digest === to.version.stamp?.digest && to.revision <= from.revision);
  if (to.revision && to.revision === from.revision) check(to.text === from.text);
  const current = new Map(from.document.definitions.map((row) => [row.id, row]));
  for (const previous of to.document.definitions) {
    const next = current.get(previous.id);
    if (!next) continue;
    check(next.createdAt === previous.createdAt && next.updatedAt >= previous.updatedAt &&
      (next.runCount ?? 0) >= (previous.runCount ?? 0));
  }
}

function restoreDestination(to: Snapshot, sealed: AutomationOwner, active: AutomationOwner) {
  const observed = readAutomationOwner(to.file);
  if (same(to.owner.version, observed.version)) {
    verify(to);
    return;
  }
  check(isDeepStrictEqual(observed.value, active) || isDeepStrictEqual(observed.value, sealed));
  const closed = isDeepStrictEqual(observed.value, active)
    ? writeAutomationOwner(to.file, observed.version, sealed) : observed.version;
  const current = openAutomationFile(to.file);
  if (current.text !== to.text) {
    check(current.version.stamp?.digest === sealed.digest);
    if (to.text !== undefined) replaceAutomationFile(to.file, current.version, to.text);
    else {
      // 只能删除本次转移刚创建、原来不存在且仍与交接内容完全相符的普通文件。
      check(same(current.version, openAutomationFile(to.file).version));
      fs.unlinkSync(to.file);
    }
  }
  check(openAutomationFile(to.file).text === to.text);
  writeAutomationOwner(to.file, closed, to.owner.value ?? newAutomationOwner());
}

/** 在其他资料复制之前取得两端快照。返回值在待处理消息的提交回调内同步执行。 */
function prepare(fromRoot: string, toRoot: string) {
  if (!path.relative(fromRoot, toRoot)) return (commit?: () => void) => commit?.();
  const from = inspect(fromRoot);
  const to = inspect(toRoot);
  const owner = from.owner.value ?? newAutomationOwner();
  canTransfer(from, to, owner);
  return (commit?: () => void) => {
    verify(from);
    verify(to);
    if (from.text === undefined) return commit?.();
    const digest = from.version.stamp!.digest;
    const sealed = { ...owner, retired: true, digest };
    const active = { chain: owner.chain, retired: false, generation: owner.generation + 1 };
    try {
      // 先停止源端，再替换已封存的目标。任一写入后进程中断，均不能出现两个可运行副本。
      writeAutomationOwner(from.file, from.owner.version, sealed);
      const destination = writeAutomationOwner(to.file, to.owner.version, sealed);
      if (from.text !== to.text) replaceAutomationFile(to.file, to.version, from.text);
      check(same(from.version, openAutomationFile(from.file).version));
      check(isDeepStrictEqual(readAutomationOwner(from.file).value, sealed));
      check(openAutomationFile(to.file).version.stamp?.digest === digest);
      writeAutomationOwner(to.file, destination, active);
      commit?.();
    } catch (error) {
      // 指针未提交时才会抛错。先证明目标已撤销，撤销不明则源端继续保留禁投标记。
      restoreDestination(to, sealed, active);
      const source = readAutomationOwner(from.file);
      if (isDeepStrictEqual(source.value, sealed)) {
        check(same(from.version, openAutomationFile(from.file).version));
        writeAutomationOwner(from.file, source.version, owner);
      }
      throw error;
    }
  };
}

function protect<T>(operation: () => T): T {
  try { return operation(); }
  catch { throw new Error("Automation transfer unavailable"); }
}

export function planAutomationMigration(fromRoot: string, toRoot: string) {
  const transfer = protect(() => prepare(fromRoot, toRoot));
  return (commit?: () => void) => protect(() => transfer(commit));
}

import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import {
  openDocumentFile, removeDocumentFile, replaceDocumentFile, sameDocumentVersion, type DocumentVersion,
} from "./localDocumentFile";
import {
  newDocumentOwner, readDocumentOwner, removeDocumentOwner, writeDocumentOwner, type DocumentOwner,
} from "./localDocumentOwnership";

interface Format<T> {
  name: string;
  error: string;
  requiresDocument?: boolean;
  decode(text: string): T;
  revision(document: T): number;
  pending(document: T): boolean;
  assertAdvance(previous: T, current: T): void;
}

function check(ok: unknown): asserts ok {
  if (!ok) throw new Error("Document transfer unavailable");
}

function inspect<T>(root: string, format: Format<T>) {
  const file = path.join(root, format.name);
  const owner = readDocumentOwner(file);
  const { text, version } = openDocumentFile(file);
  const document = text === undefined ? undefined : format.decode(text);
  check(!format.requiresDocument || !owner.value || document !== undefined);
  if (document !== undefined) check(!format.pending(document));
  return { file, text, document, version, owner };
}
type Snapshot<T> = ReturnType<typeof inspect<T>>;

function verify(snapshot: Snapshot<unknown>) {
  check(sameDocumentVersion(snapshot.version, openDocumentFile(snapshot.file).version));
  check(sameDocumentVersion(snapshot.owner.version, readDocumentOwner(snapshot.file).version));
}

/** 只向空位置或同一迁移链的旧副本写入。目标更靠前时绝不先覆盖同名转录。 */
function checkTransfer<T>(from: Snapshot<T>, to: Snapshot<T>, owner: DocumentOwner, format: Format<T>) {
  check(!owner.retired && Number.isSafeInteger(owner.generation + 1));
  if (to.document === undefined) {
    check(!to.owner.value?.retired);
    return;
  }
  const old = to.owner.value;
  check(from.document !== undefined && old?.retired && old.chain === owner.chain && old.generation < owner.generation);
  const previous = format.revision(to.document);
  const current = format.revision(from.document);
  check(old.digest === to.version.stamp?.digest && previous <= current);
  if (previous && previous === current) check(to.text === from.text);
  format.assertAdvance(to.document, from.document);
}

function restoreDestination(to: Snapshot<unknown>, sealed: DocumentOwner, active: DocumentOwner, installed: DocumentVersion) {
  const observed = readDocumentOwner(to.file);
  if (sameDocumentVersion(to.owner.version, observed.version)) {
    verify(to);
    return;
  }
  check(isDeepStrictEqual(observed.value, active) || isDeepStrictEqual(observed.value, sealed));
  const closed = isDeepStrictEqual(observed.value, active)
    ? writeDocumentOwner(to.file, observed.version, sealed) : observed.version;
  const current = openDocumentFile(to.file);
  check(sameDocumentVersion(installed, current.version));
  if (current.text !== to.text) {
    check(current.version.stamp?.digest === sealed.digest);
    if (to.text !== undefined) replaceDocumentFile(to.file, current.version, to.text);
    else removeDocumentFile(to.file, current.version);
  }
  check(openDocumentFile(to.file).text === to.text);
  if (to.owner.value) writeDocumentOwner(to.file, closed, to.owner.value);
  else removeDocumentOwner(to.file, closed);
}

/** 在其他资料复制之前取得两端快照。返回值在待处理消息的提交回调内同步执行。 */
function prepare<T>(fromRoot: string, toRoot: string, format: Format<T>) {
  if (!path.relative(fromRoot, toRoot)) return (commit?: () => void) => commit?.();
  const from = inspect(fromRoot, format);
  const to = inspect(toRoot, format);
  const owner = from.owner.value ?? newDocumentOwner();
  checkTransfer(from, to, owner, format);
  return (commit?: () => void) => {
    verify(from);
    verify(to);
    if (from.text === undefined) return commit?.();
    const digest = from.version.stamp!.digest;
    const sealed = { ...owner, retired: true, digest };
    const active = { chain: owner.chain, retired: false, generation: owner.generation + 1 };
    let installed = to.version;
    try {
      // 先停止源端，再替换已封存的目标。任一写入后中断都不能留下两个有资格的副本。
      writeDocumentOwner(from.file, from.owner.version, sealed);
      const destination = writeDocumentOwner(to.file, to.owner.version, sealed);
      if (from.text !== to.text) installed = replaceDocumentFile(to.file, to.version, from.text);
      check(sameDocumentVersion(from.version, openDocumentFile(from.file).version));
      check(isDeepStrictEqual(readDocumentOwner(from.file).value, sealed));
      check(installed.stamp?.digest === digest && sameDocumentVersion(installed, openDocumentFile(to.file).version));
      writeDocumentOwner(to.file, destination, active);
      commit?.();
    } catch (error) {
      // 指针未提交时才会抛错。先证明目标已撤销，撤销不明则源端继续保留禁投标记。
      restoreDestination(to, sealed, active, installed);
      const source = readDocumentOwner(from.file);
      if (isDeepStrictEqual(source.value, sealed)) {
        check(sameDocumentVersion(from.version, openDocumentFile(from.file).version));
        writeDocumentOwner(from.file, source.version, owner);
      }
      throw error;
    }
  };
}

export function planDocumentMigration<T>(fromRoot: string, toRoot: string, format: Format<T>) {
  function protect<R>(operation: () => R): R {
    try { return operation(); }
    catch { throw new Error(format.error); }
  }
  const transfer = protect(() => prepare(fromRoot, toRoot, format));
  return (commit?: () => void) => protect(() => transfer(commit));
}

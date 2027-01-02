import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  inspect, requireMigration, verifyEntry, verifyParents, verifyRoot, type FileEvidence, type RootEvidence,
} from "./dataRootProof";

type Settlement = (published: boolean) => Promise<void>;

/** 普通文件包含二进制资料，流式核验，避免整份常驻内存。 */
export async function fileDigest(file: string, expected: FileEvidence) {
  requireMigration(!expected.directory && inspect(file)?.stamp === expected.stamp);
  const hash = createHash("sha256");
  for await (const chunk of fs.createReadStream(file)) hash.update(chunk);
  requireMigration(inspect(file)?.stamp === expected.stamp);
  return hash.digest("hex");
}

/** 原件只备份在目标根本次独占的私有目录里，按原路径保留，启动扫描不会读到旧转录。 */
export function createCopyTransaction(target: RootEvidence) {
  requireMigration(target.identity);
  const actions: Settlement[] = [];
  const defer = (action: Settlement) => { actions.push(action); };
  const installed = new Map<string, FileEvidence>();
  const saved: RootEvidence = {
    root: path.join(target.root, ".migration-" + randomUUID()),
    parent: target.identity, existing: false, files: new Map(),
  };

  // 最后才尝试移除自己创建的空目录。不递归删除，也不清理其他未结束的事务。
  defer(async () => {
    if (!saved.identity) return;
    for (const [name, entry] of [...saved.files].reverse()) {
      if (!entry.directory) continue;
      try {
        verifyParents(saved, name);
        verifyEntry(saved, name);
        fs.rmdirSync(path.join(saved.root, name));
      } catch { /* 仍有备份、目录已变更或被占用。 */ }
    }
    verifyRoot(saved);
    fs.rmdirSync(saved.root);
  });

  async function preserve(name: string) {
    const original = target.files.get(name);
    if (!original) return;
    requireMigration(!original.directory);
    verifyParents(target, name);
    verifyEntry(target, name);
    if (!saved.identity) {
      fs.mkdirSync(saved.root, { mode: 0o700 });
      const created = inspect(saved.root);
      requireMigration(created?.directory);
      saved.identity = created.stamp;
    }
    verifyParents(saved, name, true);
    const file = path.join(target.root, name);
    const backup = path.join(saved.root, name);
    await fs.promises.copyFile(file, backup, fs.constants.COPYFILE_EXCL);
    verifyParents(saved, name);
    const prior = inspect(backup);
    requireMigration(prior && !prior.directory && prior.size === original.size);
    prior.digest = await fileDigest(backup, prior);
    requireMigration(prior.digest === (original.digest ?? await fileDigest(file, original)));
    verifyParents(saved, name);
    verifyParents(target, name);
    verifyEntry(target, name);
    saved.files.set(name, prior);

    defer(async (published) => {
      verifyParents(saved, name);
      verifyEntry(saved, name);
      verifyParents(target, name);
      verifyEntry(target, name);
      const written = installed.get(name);
      // 替换前就失败且原件仍在，可释放这份冗余副本。回执不明或被外部改写时保留现场。
      if (published || !written) {
        fs.unlinkSync(backup);
        return;
      }
      requireMigration(written.digest && await fileDigest(file, written) === written.digest);
      requireMigration(await fileDigest(backup, prior) === prior.digest);
      verifyParents(saved, name);
      verifyEntry(saved, name);
      verifyParents(target, name);
      verifyEntry(target, name);
      fs.renameSync(backup, file);
    });
  }

  function record(name: string, entry: FileEvidence) {
    installed.set(name, entry);
    target.files.set(name, entry);
  }

  function verify() {
    for (const name of installed.keys()) {
      verifyParents(target, name);
      verifyEntry(target, name);
    }
    for (const [name, file] of saved.files) {
      if (file.directory) continue;
      verifyParents(saved, name);
      verifyEntry(saved, name);
    }
  }

  async function settle(published: boolean) {
    for (const action of actions.reverse()) {
      try { await action(published); }
      catch { /* 无法安全回退的文件保留独立备份，继续处理其他文件。 */ }
    }
  }
  return { defer, preserve, record, verify, settle };
}

export type CopyTransaction = ReturnType<typeof createCopyTransaction>;

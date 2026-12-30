import { randomUUID } from "node:crypto";
import { constants, type BigIntStats } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import type { ApplyGuard, BaselineApplyFile } from "./apply.ts";
import { assertWritableGitPath } from "./project-path.ts";
import { renameWithRetry } from "./rename-file.ts";

type Identity = BigIntStats | null;
interface Target {
  absolute: string;
  parents: string[];
  current: Identity;
}

function requireSafe(test: unknown): asserts test {
  if (!test) throw new Error("Unsafe or changed apply target");
}

function key(file: string): string {
  return process.platform === "win32" ? file.toLowerCase() : file;
}

async function stat(file: string): Promise<Identity> {
  try {
    return await fs.lstat(file, { bigint: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

function sameNode(a: BigIntStats, b: BigIntStats): boolean {
  return a.dev === b.dev && a.ino === b.ino && a.birthtimeNs === b.birthtimeNs;
}

function regular(info: Identity): info is BigIntStats {
  return !!info && info.isFile() && info.nlink === 1n;
}

function sameFile(actual: Identity, expected: Identity): boolean {
  if (!actual || !expected) return actual === expected;
  return regular(actual) && sameNode(actual, expected) && actual.size === expected.size &&
    actual.mode === expected.mode && actual.mtimeNs === expected.mtimeNs && actual.ctimeNs === expected.ctimeNs;
}

/** 独占发布会改变链接数和变更时间。此时只承认两条都仍指向本次原件的路径。 */
function linked(info: Identity, staged: BigIntStats): info is BigIntStats {
  return !!info && info.isFile() && info.nlink === 2n && sameNode(info, staged) &&
    info.size === staged.size && info.mode === staged.mode && info.mtimeNs === staged.mtimeNs;
}

async function writable(absolute: string, info: Identity) {
  requireSafe(info && (info.mode & 0o222n) !== 0n);
  await fs.access(absolute, constants.W_OK);
}

/** 受限批次记录每一级原始目录和目标身份。批准、重试或回滚时不能转向同名替换项。 */
export class GuardedWorkspace {
  private readonly directories = new Map<string, Identity>();
  private readonly targets = new Map<string, Target>();
  private readonly created: { target: Target; directory: string }[] = [];

  private constructor(private readonly root: string, private readonly guard: ApplyGuard) {}

  static async capture(root: string, files: readonly BaselineApplyFile[], guard: ApplyGuard): Promise<GuardedWorkspace> {
    requireSafe(typeof guard?.read === "function" && typeof guard.beforeReplace === "function" &&
      (guard.active === undefined || typeof guard.active === "function"));
    const { exclusiveCreate } = guard;
    requireSafe(exclusiveCreate === undefined || exclusiveCreate === false || (exclusiveCreate === true &&
      files.length === 1 && files[0].expectedHash === null && files[0].restoreHash !== null));
    const workspace = new GuardedWorkspace(root, {
      exclusiveCreate,
      read: guard.read.bind(guard), beforeReplace: guard.beforeReplace.bind(guard), active: guard.active?.bind(guard),
    });
    const names = new Set<string>();
    for (const file of files) {
      assertWritableGitPath(file.path);
      const segments = file.path.split("/");
      requireSafe(!segments.some((part) => /[. ]$/.test(part)));
      const absolute = path.join(root, ...segments);
      requireSafe(!names.has(key(absolute)) && !workspace.directories.has(key(absolute)));
      names.add(key(absolute));
      const parents = [root];
      for (const segment of segments.slice(0, -1)) parents.push(path.join(parents.at(-1)!, segment));
      for (const parent of parents) {
        const name = key(parent);
        requireSafe(!names.has(name));
        const current = await stat(parent);
        requireSafe(current ? current.isDirectory() && !current.isSymbolicLink() : parent !== root);
        if (!workspace.directories.has(name)) workspace.directories.set(name, current);
        else workspace.checkDirectory(parent, current);
      }
      const current = await stat(absolute);
      requireSafe(!current || regular(current));
      workspace.targets.set(file.path, { absolute, parents, current });
    }
    return workspace;
  }

  private checkDirectory(directory: string, current: Identity) {
    const expected = this.directories.get(key(directory));
    if (expected === null) requireSafe(current === null);
    else requireSafe(current && current.isDirectory() && !current.isSymbolicLink() && expected && sameNode(current, expected));
  }

  private async parents(target: Target) {
    requireSafe(path.relative(this.root, await fs.realpath(this.root)) === "");
    let parent = this.root;
    for (const directory of target.parents) {
      const current = await stat(directory);
      this.checkDirectory(directory, current);
      if (current) parent = directory;
    }
    return parent;
  }

  async read(name: string): Promise<Uint8Array | null> {
    const target = this.targets.get(name);
    requireSafe(target);
    await this.parents(target);
    const current = await stat(target.absolute);
    requireSafe(!current || regular(current));
    const data = await this.guard.read(name);
    requireSafe(data === null || data instanceof Uint8Array);
    return data;
  }

  /** 内容不同先由调用方给出原有的哈希冲突；相同仍须复核身份、权限与存在性。 */
  async verify(name: string, exists: boolean): Promise<number | null> {
    const target = this.targets.get(name);
    requireSafe(target);
    const parent = await this.parents(target);
    await writable(parent, await stat(parent));
    const current = await stat(target.absolute);
    requireSafe(!!current === exists && sameFile(current, target.current));
    if (!current) return null;
    await writable(target.absolute, current);
    return Number(current.mode & 0o7777n);
  }

  authorize(name: string, first: boolean): Promise<void> {
    return this.guard.beforeReplace(name, first);
  }

  private async createParents(target: Target, check: () => Promise<void>, confirm?: () => void) {
    for (const directory of target.parents) {
      if (this.directories.get(key(directory)) !== null) continue;
      await check();
      await this.parents(target);
      // 每次只创建一级。并发创建即冲突，不接受另一个写入者的同名目录。
      confirm?.();
      await fs.mkdir(directory);
      const current = await stat(directory);
      requireSafe(current && current.isDirectory() && !current.isSymbolicLink());
      this.directories.set(key(directory), current);
      this.created.push({ target, directory });
    }
  }

  async removeEmptyParents() {
    for (const { target, directory } of [...this.created].reverse()) {
      try {
        await this.parents(target);
        await fs.rmdir(directory);
        this.directories.set(key(directory), null);
      } catch {
        // 已替换、有额外内容或被占用时保留现场。
      }
    }
  }

  async replace(name: string, content: Uint8Array | null, mode: number | null, undo: boolean, check: () => Promise<void>) {
    const target = this.targets.get(name);
    requireSafe(target);
    const { active } = this.guard;
    const confirm = !undo && active ? () => requireSafe(active() === true) : undefined;
    if (content === null) {
      await check();
      confirm?.();
      await fs.unlink(target.absolute);
      target.current = null;
      return;
    }
    await this.createParents(target, check, confirm);
    await this.parents(target);
    const temp = target.absolute + "." + randomUUID() + ".tmp";
    confirm?.();
    const handle = await fs.open(temp, "wx", mode ?? 0o666);
    let created: BigIntStats | undefined;
    let staged: Identity = null;
    let published = false;
    try {
      try {
        created = await handle.stat({ bigint: true });
        await handle.writeFile(content);
        // 仅在本次独占的临时文件上保留原件权限，绝不提权用户的只读目标。
        if (mode !== null && process.platform !== "win32") await handle.chmod(mode);
        await handle.sync();
      } finally {
        await handle.close();
      }
      staged = await stat(temp);
      requireSafe(regular(staged) && sameNode(staged, created) && staged.size === BigInt(content.byteLength));
      const beforeRename = async () => {
        await check();
        await this.parents(target);
        requireSafe(sameFile(await stat(temp), staged));
        requireSafe(sameFile(await stat(target.absolute), target.current));
      };
      await beforeRename();
      if (!undo && this.guard.exclusiveCreate) {
        requireSafe(!target.current);
        confirm?.();
        // 存在性校验与发布不可分割，并发创建者优先。文件系统不支持时明确拒绝。
        await fs.link(temp, target.absolute);
        published = true;
        await this.parents(target);
        const actual = await stat(target.absolute);
        const source = await stat(temp);
        requireSafe(linked(actual, staged) && linked(source, staged) && actual.ctimeNs === source.ctimeNs);
        await fs.unlink(temp);
      } else {
        await renameWithRetry(temp, target.absolute, beforeRename, confirm);
      }
      const installed = await stat(target.absolute);
      // 覆盖刚删去的同名项时，文件系统可能沿用旧创建时间。此处以临时文件的设备和文件号
      // 证明安装的是本次写入，后续校验与回滚均使用安装之后的完整身份。
      requireSafe(regular(installed) && installed.dev === staged.dev && installed.ino === staged.ino &&
        installed.mtimeNs === staged.mtimeNs &&
        installed.mode === staged.mode && installed.size === staged.size);
      target.current = installed;
    } catch (error) {
      // 发布后失去双路径证明或无法清理时，保留现场，不按原路径重试删除。
      if (published) throw error;
      // 清理必须仍能证明是本次创建的临时文件。父目录或同名文件被换过时不碰它。
      try {
        await this.parents(target);
        const current = await stat(temp);
        if (created && regular(current) && sameNode(current, created) && (!staged || sameFile(current, staged))) {
          await fs.unlink(temp);
        }
      } catch {
        // 清理失败不能掩盖导致回滚的原始错误。
      }
      throw error;
    }
  }
}

import { createHash } from "node:crypto";
import { cp, lstat, mkdir, mkdtemp, readFile, readdir, rename, rm } from "node:fs/promises";
import path from "node:path";
import { atomicJson, exists, json, record, safePath, string, validateTree, within } from "./files";
import { normalizeSource } from "./git";
import { sourceIdentity } from "./marketStore";
import type { InstallPreview } from "./protocol";

export const receipt = ".installation.json";
export const installedDirectory = /^installed-[a-f0-9]{16}$/;
const journal = "update.json";
const stagePattern = /^\.install-(installed-[a-f0-9]{16})-[a-zA-Z0-9]{6}$/;
const needsRecovery = "Update failed. The previous installation needs recovery.";
const unmanaged = "Refusing to overwrite an unmanaged plugin.";

// 启动扫描和安装服务可能来自两条调用链。只串行化磁盘变更，不在持有队列时调用宿主。
let queue: Promise<void> = Promise.resolve();
function exclusive<T>(action: () => Promise<T>): Promise<T> {
  const next = queue.then(action);
  queue = next.then(() => undefined, () => undefined);
  return next;
}

/** 目录和回执都必须是原件。目录移动不改写回执，路径规整也不能改变回执中的来源标识。 */
async function identify(dir: string, id: string): Promise<string> {
  const info = await lstat(dir, { bigint: true });
  const file = path.join(dir, receipt);
  if (!info.isDirectory() || !info.ino || !(await lstat(file)).isFile()) throw new Error(unmanaged);
  const raw = await readFile(file);
  const row = record(JSON.parse(raw.toString("utf8")));
  const { url, path: subdir, ref } = record(row.source);
  if (row.id !== id || row.installable !== true || !["native", "bundle"].includes(string(row.format)) ||
      !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(string(row.commit)) || !Number.isFinite(Date.parse(string(row.installedAt))) ||
      typeof url !== "string" || typeof subdir !== "string" || (ref !== undefined && typeof ref !== "string")) throw new Error(unmanaged);
  const source = { url, path: subdir, ref };
  normalizeSource(source);
  if ("installed-" + sourceIdentity(source) !== id) throw new Error(unmanaged);
  return [info.dev, info.ino, info.birthtimeNs, createHash("sha256").update(raw).digest("hex")].join(":");
}

const cleanup = (stage: string) => rm(stage, { recursive: true, force: true }).catch(() => undefined);

/** 只恢复尚未发布的事务。payload 一旦移入正式目录，即便用户日后卸载也不能复活旧版。 */
async function reconcile(root: string, name: string, id: string): Promise<boolean> {
  const stage = within(root, name);
  const backup = path.join(stage, "backup");
  const payload = path.join(stage, "payload");
  const target = within(root, id);
  const file = path.join(stage, journal);
  if (!(await lstat(stage)).isDirectory() || !(await exists(backup))) return false;
  const pending = await exists(payload);
  if ((await readdir(stage)).some((child) => child !== "payload" && child !== "backup" && child !== journal)) return pending;
  if (!(await lstat(file)).isFile()) return pending;
  const row = record(await json(file));
  if (row.schema !== 1 || row.stage !== name || row.id !== id) return pending;
  if (await identify(backup, id) !== row.before) return pending;
  if (!pending) {
    if (await exists(target) && await identify(target, id) === row.after) await cleanup(stage);
    return false;
  }
  if (await exists(target) || await identify(payload, id) !== row.after) return true;
  await safePath(root, name + "/backup");
  await validateTree(backup);
  if (await identify(backup, id) !== row.before || await exists(target)) return true;
  await rename(backup, target);
  await cleanup(stage);
  return false;
}

async function recover(root: string, requestedId?: string): Promise<void> {
  if (!await exists(root) || !(await lstat(root)).isDirectory()) return;
  for (const entry of await readdir(root, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const id = stagePattern.exec(entry.name)?.[1];
    if (!id || (requestedId && id !== requestedId)) continue;
    // 单个备份不可核实时保留现场，不阻塞其他插件。该来源不能当作全新安装覆盖。
    const pending = await reconcile(root, entry.name, id).catch(() => true);
    if (pending && requestedId === id) throw new Error(needsRecovery);
  }
}

export function recoverInterruptedUpdates(root: string): Promise<void> {
  return exclusive(() => recover(root));
}

export function recoverForSource(root: string, id: string): Promise<void> {
  return exclusive(() => recover(root, id));
}

/** 不依赖快照中的同名项。只允许删除本次重新核实过来源的受管目录。 */
export function uninstallManaged(root: string, id: string): Promise<void> {
  return exclusive(async () => {
    const rejected = "Only managed plugins can be uninstalled.";
    if (typeof id !== "string" || !installedDirectory.test(id)) throw new Error(rejected);
    await recover(root, id);
    const target = within(root, id);
    try {
      if (!(await lstat(root)).isDirectory()) throw new Error(rejected);
      await safePath(root, id);
      const original = await identify(target, id);
      await validateTree(target);
      if (await identify(target, id) !== original) throw new Error(rejected);
    } catch { throw new Error(rejected); }
    await rm(target, { recursive: true });
  });
}

export function installPrepared(root: string, sourceDir: string, preview: InstallPreview): Promise<void> {
  return exclusive(async () => {
    const { token: _token, replacing, ...metadata } = preview;
    const { id } = metadata;
    await mkdir(root, { recursive: true });
    if (!(await lstat(root)).isDirectory()) throw new Error(unmanaged);
    await recover(root, id);
    const target = within(root, id);
    const previous = await exists(target) ? await identify(target, id).catch(() => { throw new Error(unmanaged); }) : undefined;
    if (replacing !== !!previous) throw new Error("Install preview expired. Preview the repository again.");
    const stage = await mkdtemp(path.join(root, ".install-" + id + "-"));
    const payload = path.join(stage, "payload");
    const backup = path.join(stage, "backup");
    let keepBackup = false;
    try {
      await cp(sourceDir, payload, { recursive: true, filter: (file) => path.basename(file) !== ".git" });
      await atomicJson(path.join(payload, receipt), { ...metadata, installedAt: new Date().toISOString() });
      if (previous) {
        await validateTree(target);
        // 先写事务凭据再移动原件，重启可区分中断更新与无关的目录残留。
        await atomicJson(path.join(stage, journal), {
          schema: 1, id, stage: path.basename(stage), before: previous, after: await identify(payload, id),
        });
        if (await identify(target, id) !== previous) throw new Error(unmanaged);
        await rename(target, backup);
        keepBackup = true;
      }
      try {
        if (previous && await identify(backup, id) !== previous) throw new Error(unmanaged);
        if (await exists(target)) throw new Error(unmanaged);
        await rename(payload, target);
        keepBackup = false;
      } catch (error) {
        if (!previous) throw error;
        try {
          if (await identify(backup, id) !== previous || await exists(target)) throw new Error(needsRecovery);
          await rename(backup, target);
          keepBackup = false;
        } catch { throw new Error(needsRecovery); }
        throw new Error("Update failed. The previous installation was preserved.");
      }
    } finally {
      if (!keepBackup) await cleanup(stage);
    }
  });
}

// 无项目会话的暂存工作区：会话既未绑定项目、也没有全局工作区时的最终
// 落点——每会话独立目录（~/.innocence/tmp/<sessionId>，按需创建），让
// 文件/终端工具锚定在用户数据命名空间，而不是进程安装目录
// （process.cwd()）。未绑定的暂存随转录清理；已绑定的工作区保留产物。模块保持
// electron-free，vitest 可直接驱动（同 sessions.ts 约定）。
import { lstatSync, mkdirSync, realpathSync } from "node:fs";
import { lstat, mkdir, realpath, rm, rmdir } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

// 持久化索引里的 id 是自由字符串（loadSessionIndex 只校验 string），拼路径
// 前必须挡住遍历分量：仅放行字母/数字/下划线/连字符，路径分隔符、点等
// 一律拒绝。
const SAFE_SESSION_ID = /^[A-Za-z0-9_-]+$/;

/** Per-session scratch dir under the user-space data root; undefined for ids
 *  that could traverse out of the tmp namespace. */
export function sessionScratchDir(sessionId: string, homeDir: string = os.homedir()): string | undefined {
  if (!SAFE_SESSION_ID.test(sessionId)) return undefined;
  return path.join(homeDir, ".innocence", "tmp", sessionId);
}

function outside(base: string, value: string) {
  const relative = path.relative(path.toNamespacedPath(base), path.toNamespacedPath(value));
  return relative === ".." || relative.startsWith(".." + path.sep) || path.isAbsolute(relative);
}

/** 专属临时工作区即使绑定在会话上，也不能成为持久授权的项目根。 */
export function projectRootForRules(root?: string, homeDir = os.homedir()): string | undefined {
  if (!root || !path.isAbsolute(root)) return;
  const scratch = path.join(homeDir, ".innocence", "tmp");
  if (!outside(scratch, root)) return;
  // 分叉会话可能沿用原工作区；目录别名也不能让临时目录获得项目授权。
  let physical: string;
  try { physical = realpathSync.native(scratch); }
  catch (error) { return (error as NodeJS.ErrnoException).code === "ENOENT" ? root : undefined; }
  try { return outside(physical, realpathSync.native(root)) ? root : undefined; }
  catch { return; }
}

/** 后台会话在第一条元数据写入前就分配专属工作区，拒绝复用或重定向已有目录。 */
export function allocateSessionScratchDir(id: string, homeDir = os.homedir()): string {
  const root = sessionScratchDir(id, homeDir);
  if (!root || !path.isAbsolute(homeDir)) throw new Error("Invalid session workspace");
  // 逐级创建并检查，不能先递归创建后代再检查父目录是否重定向。
  const canonical = realpathSync.native(homeDir);
  for (const dir of [path.dirname(path.dirname(root)), path.dirname(root), root]) {
    try {
      mkdirSync(dir, { mode: 0o700 });
    } catch (error) {
      if (dir === root || (error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
    const stat = lstatSync(dir);
    const expected = path.join(canonical, path.relative(homeDir, dir));
    if (!stat.isDirectory() || stat.isSymbolicLink() || path.relative(expected, realpathSync.native(dir)))
      throw new Error("Invalid session workspace");
  }
  return root;
}

/** Ensures the session's scratch dir exists (recursive, idempotent); undefined
 *  for unsafe ids so callers keep their existing fallback chain. */
export async function ensureSessionScratchDir(sessionId: string, homeDir?: string): Promise<string | undefined> {
  const dir = sessionScratchDir(sessionId, homeDir);
  if (dir) await mkdir(dir, { recursive: true });
  return dir;
}

/** Best-effort scratch cleanup on session delete（与转录删除同一契约：失败
 *  不阻断删除，被占用的目录留给后续手动清理）。异步执行并带 Windows 重试
 *  ——暂存目录可能是工具落盘的大树，同步递归删除会阻塞主进程事件循环。 */
export async function removeSessionScratchDir(
  sessionId: string,
  homeDir = os.homedir(),
  owner?: { workspaceRoot?: string; others(): Iterable<{ workspaceRoot?: string }> },
): Promise<void> {
  const dir = sessionScratchDir(sessionId, homeDir);
  if (!dir || !path.isAbsolute(homeDir)) return;
  try {
    // 删除时也核实父目录，防止创建后被替换。任何不确定的目录原样保留。
    const expected = path.join(await realpath(homeDir), ".innocence", "tmp", sessionId);
    const physical = await realpath(dir);
    if (path.relative(expected, physical) || (await lstat(dir)).isSymbolicLink()) return;
    if (owner) {
      if (owner.workspaceRoot && path.relative(owner.workspaceRoot, dir)) return;
      const checked = new Set<string>();
      for (const { workspaceRoot } of owner.others()) {
        if (!workspaceRoot || checked.has(workspaceRoot)) continue;
        checked.add(workspaceRoot);
        if (!outside(dir, workspaceRoot) || !outside(physical, await realpath(workspaceRoot))) return;
      }
      // 已绑定目录可能存放用户产物，永不递归删除。
      if (owner.workspaceRoot) {
        await rmdir(dir);
        return;
      }
    }
    await rm(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  } catch {
    // Removal is best-effort; a locked dir simply outlives the session.
  }
}

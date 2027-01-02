/**
 * Private on-disk storage for InnocenceHarness task data.
 *
 * Every path this package hands out lives under a caller-provided root and is
 * hardened on creation:
 * - POSIX: directories 0700, files 0600 (explicit chmod after create, so a
 *   restrictive umask can never widen access and a permissive one can never
 *   leak through).
 * - Windows: replace the root DACL on every open. New directories are
 *   protected as they are created, and files inherit the restricted ACL.
 *
 * The package is deliberately generic (path management and file primitives
 * only) so P2/P3 can reuse it without task-domain knowledge.
 */
import { execFile as execFileCallback } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";

const promisifiedExecFile = promisify(execFileCallback);

const DIR_MODE = 0o700;
const FILE_MODE = 0o600;

/** Runs a command and returns its stdout/stderr; injectable for tests. */
export type ExecRunner = (
  file: string, args: readonly string[], env?: Readonly<Record<string, string>>,
) => Promise<{ stdout: string; stderr: string }>;

// 桌面启动时 PATH 可能缺少系统目录。固定可执行文件和工作目录，不搜索启动位置。
function systemTool(...parts: string[]): string {
  const root = process.env.SystemRoot || process.env.WINDIR || "C:\\Windows";
  if (!/^[A-Za-z]:[\\/]/.test(root)) throw new Error("secure-storage: invalid system directory");
  return path.win32.join(root, "System32", ...parts);
}

const defaultExecFile: ExecRunner = (file, args, env) =>
  promisifiedExecFile(file, args, {
    windowsHide: true, cwd: path.win32.dirname(file), env: env ? { ...process.env, ...env } : process.env,
  });

/**
 * Canonical subpaths this package knows how to create. The fixed P1 task
 * layout (objects/checkpoints/events/backup/temp/apply-journal) plus the
 * cross-process lock trees live here so every producer agrees on names.
 */
export const SECURE_SUBDIRS = [
  "objects",
  "checkpoints",
  "events",
  "backup",
  "temp",
  "apply-journal",
  "locks",
  "locks/workspace",
  "locks/task",
] as const;

export type SecureSubdir = (typeof SECURE_SUBDIRS)[number];

export interface SecureStorageOptions {
  /** Subpaths to create eagerly (relative, "/"-separated). Default: all SECURE_SUBDIRS. */
  dirs?: readonly string[];
  /** Overrides process.platform; used by unit tests to pin a branch. */
  platform?: string;
  /** Injectable command runner for access-control operations. */
  execFile?: ExecRunner;
  /** Pre-resolved current-user SID; skips the `whoami` lookup when provided. */
  windowsSid?: string;
}

export interface ExclusiveCreateResult {
  path: string;
  created: boolean;
}

export interface SecureStorage {
  readonly root: string;
  /** Idempotently creates a secured directory under root and returns its absolute path. */
  ensureDir(relativePath: string): Promise<string>;
  /** Containment-checked absolute path for a relative entry; never creates anything. */
  resolve(relativePath: string): string;
  /** Like resolve() for a canonical subdirectory name (e.g. "locks/task"). */
  subdir(name: string): string;
  /** Creates a unique secured directory under `<root>/temp`. */
  createTempDir(prefix?: string): Promise<string>;
  /** Writes a 0600 file in place (fsync'd). Parent directory is created if needed. */
  writeFile(relativePath: string, content: string | Uint8Array): Promise<string>;
  /** 临时文件写稳后执行可选核验，抛错则放弃原子替换，保留原件。 */
  writeFileAtomic(relativePath: string, content: string | Uint8Array, beforePublish?: () => Promise<void>): Promise<string>;
  /** Appends to a 0600 file (fsync'd), creating it when missing. */
  appendFile(relativePath: string, content: string | Uint8Array): Promise<string>;
  /**
   * Creates a 0600 file only if it does not exist. The file is published
   * atomically WITH its full content: content is written+fsync'd to a temp
   * sibling and `link()`ed into place (EEXIST means someone else won), so
   * other processes can never observe an empty/partial file at the target.
   */
  createFileExclusive(relativePath: string, content: string | Uint8Array): Promise<ExclusiveCreateResult>;
  readFile(relativePath: string): Promise<Uint8Array>;
  readTextFile(relativePath: string): Promise<string>;
  fileExists(relativePath: string): Promise<boolean>;
  /** Unlinks a file; a missing file is not an error. */
  deleteFile(relativePath: string): Promise<void>;
  /** Entry names of a directory under root (root itself when omitted). */
  listDir(relativePath?: string): Promise<string[]>;
}

/** True when `relativePath` is a safe "/"-separated relative path that cannot escape the root. */
export function isSafeRelativePath(relativePath: string): boolean {
  if (relativePath === "" || relativePath.length > 1024) {
    return false;
  }
  if (relativePath.includes("\0") || relativePath.includes("\\")) {
    return false;
  }
  if (relativePath.startsWith("/")) {
    return false;
  }
  if (/^[A-Za-z]:/.test(relativePath)) {
    return false;
  }
  const segments = relativePath.split("/");
  return segments.every((segment) => segment.length > 0 && segment !== "." && segment !== "..");
}

let cachedSid: string | null = null;

/** Resolves the current user's SID via `whoami` (cached per process). */
export async function currentProcessSid(exec: ExecRunner = defaultExecFile): Promise<string> {
  if (cachedSid !== null) {
    return cachedSid;
  }
  const { stdout } = await exec(systemTool("whoami.exe"), ["/user", "/fo", "csv", "/nh"]);
  const match = stdout.match(/S-1-\d+(?:-\d+)*/);
  if (match === null) {
    throw new Error("secure-storage: unable to determine the current user SID");
  }
  cachedSid = match[0];
  return cachedSid;
}

interface StorageContext {
  root: string;
  platform: string;
  exec: ExecRunner;
  windowsSid?: string;
}

function assertSafe(relativePath: string): string {
  if (!isSafeRelativePath(relativePath)) {
    throw new Error(`secure-storage: unsafe relative path: ${JSON.stringify(relativePath)}`);
  }
  return relativePath;
}

// 禁用继承不会清掉已有的显式授权。一次替换根目录的访问控制列表，保留所有者和审计设置。
// 脚本固定不变。路径和账号标识仅作为环境数据传入，不能参与命令解析。
const restrictRoot = [
  "$ErrorActionPreference = 'Stop'",
  "$sid = [System.Security.Principal.SecurityIdentifier]::new($env:IH_STORAGE_SID)",
  "$acl = [System.Security.AccessControl.DirectorySecurity]::new()",
  "$acl.SetAccessRuleProtection($true, $false)",
  "$acl.AddAccessRule([System.Security.AccessControl.FileSystemAccessRule]::new($sid, 'FullControl', 'ContainerInherit, ObjectInherit', 'None', 'Allow'))",
  "[System.IO.Directory]::SetAccessControl($env:IH_STORAGE_ROOT, $acl)",
].join("\n");

/** Restricts a freshly created (or just-opened root) directory to the current user. */
async function hardenDirectory(context: StorageContext, absolutePath: string): Promise<void> {
  if (context.platform === "win32") {
    const sid = context.windowsSid ?? (await currentProcessSid(context.exec));
    if (absolutePath === context.root) {
      const shell = systemTool("WindowsPowerShell", "v1.0", "powershell.exe");
      await context.exec(shell, ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", restrictRoot], {
        IH_STORAGE_ROOT: absolutePath, IH_STORAGE_SID: sid,
      });
      return;
    }
    await context.exec(systemTool("icacls.exe"), [absolutePath, "/inheritance:r", "/grant:r", `*${sid}:(OI)(CI)(F)`]);
    return;
  }
  await fs.chmod(absolutePath, DIR_MODE);
}

async function openSecureFile(absolutePath: string, flag: "a" | "w" | "wx", content: string | Uint8Array): Promise<void> {
  const handle = await fs.open(absolutePath, flag, FILE_MODE);
  try {
    // Explicit chmod defeats both a widened and a narrowed umask.
    await handle.chmod(FILE_MODE);
    const data = typeof content === "string" ? Buffer.from(content, "utf8") : Buffer.from(content);
    await handle.writeFile(data);
    await handle.sync();
    await handle.close();
  } catch (error) {
    if (handle.fd !== -1) await handle.close().catch(() => undefined);
    // 仅独占创建成功的临时文件归本次写入所有，预先存在的目标绝不能删除。
    if (flag === "wx") await fs.unlink(absolutePath).catch(() => undefined);
    throw error;
  }
}

async function ensureDirAbsolute(context: StorageContext, absolutePath: string): Promise<void> {
  const relative = path.relative(context.root, absolutePath).split(path.sep).join("/");
  const segments = relative === "" ? [] : assertSafe(relative).split("/");
  let current = context.root;
  for (const segment of segments) {
    current = path.join(current, segment);
    let created = false;
    try {
      await fs.mkdir(current);
      created = true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") {
        continue; // created by a concurrent process; already hardened by its creator
      }
      throw error;
    }
    if (created) {
      await hardenDirectory(context, current);
    }
  }
}

/**
 * Opens (creating when absent) a hardened private storage root. The root is
 * re-hardened on every open so a pre-existing directory converges to the
 * current-user-only ACL; existing subdirectories are left untouched.
 */
export async function openSecureStorage(rootDir: string, options: SecureStorageOptions = {}): Promise<SecureStorage> {
  const context: StorageContext = {
    root: path.resolve(rootDir),
    platform: options.platform ?? process.platform,
    exec: options.execFile ?? defaultExecFile,
    windowsSid: options.windowsSid,
  };

  await fs.mkdir(context.root, { recursive: true });
  await hardenDirectory(context, context.root);

  const dirs = options.dirs ?? SECURE_SUBDIRS;
  for (const dir of dirs) {
    await ensureDirAbsolute(context, path.join(context.root, ...assertSafe(dir).split("/")));
  }

  const resolveEntry = (relativePath: string): string => {
    if (relativePath === "") {
      return context.root;
    }
    const safe = assertSafe(relativePath);
    return path.join(context.root, ...safe.split("/"));
  };

  const resolveStrict = (relativePath: string): string => {
    if (relativePath === "") {
      throw new Error("secure-storage: empty relative path");
    }
    return resolveEntry(relativePath);
  };

  const ensureParent = async (relativePath: string): Promise<string> => {
    const parent = path.posix.dirname(assertSafe(relativePath));
    const absolute = resolveEntry(relativePath);
    if (parent !== ".") {
      await ensureDirAbsolute(context, path.dirname(absolute));
    }
    return absolute;
  };

  return {
    root: context.root,

    async ensureDir(relativePath) {
      const absolute = resolveEntry(relativePath);
      await ensureDirAbsolute(context, absolute);
      return absolute;
    },

    resolve(relativePath: string): string {
      return resolveStrict(relativePath);
    },

    subdir(name: string): string {
      return resolveStrict(name);
    },

    async createTempDir(prefix = "tmp") {
      const tempRoot = resolveEntry("temp");
      await ensureDirAbsolute(context, tempRoot);
      const dir = await fs.mkdtemp(path.join(tempRoot, `${prefix}-`));
      if (context.platform !== "win32") {
        await fs.chmod(dir, DIR_MODE);
      }
      return dir;
    },

    async writeFile(relativePath, content) {
      const absolute = await ensureParent(relativePath);
      await openSecureFile(absolute, "w", content);
      return absolute;
    },

    async writeFileAtomic(relativePath, content, beforePublish) {
      const absolute = await ensureParent(relativePath);
      const tempRoot = resolveEntry("temp");
      await ensureDirAbsolute(context, tempRoot);
      const tempPath = path.join(tempRoot, `${randomUUID()}.tmp`);
      await openSecureFile(tempPath, "wx", content);
      try {
        // 临时文件写稳后才做最终核验。核验未通过时只清理本次临时文件。
        if (beforePublish) await beforePublish();
        await fs.rename(tempPath, absolute);
      } catch (error) {
        await fs.unlink(tempPath).catch(() => undefined);
        throw error;
      }
      return absolute;
    },

    async appendFile(relativePath, content) {
      const absolute = await ensureParent(relativePath);
      await openSecureFile(absolute, "a", content);
      return absolute;
    },

    async createFileExclusive(relativePath, content) {
      const absolute = await ensureParent(relativePath);
      // Write the complete content to a temp sibling (same directory ⇒ same
      // volume), then link it into place: link(2) fails atomically with
      // EEXIST when the target exists, so the target only ever appears with
      // its full content — an empty or partially written file is unobservable.
      const temp = `${absolute}.${randomUUID()}.tmp`;
      await openSecureFile(temp, "w", content);
      try {
        await fs.link(temp, absolute);
      } catch (error) {
        await fs.rm(temp, { force: true });
        if ((error as NodeJS.ErrnoException).code === "EEXIST") {
          return { path: absolute, created: false };
        }
        throw error;
      }
      await fs.rm(temp, { force: true });
      return { path: absolute, created: true };
    },

    async readFile(relativePath) {
      const buffer = await fs.readFile(resolveStrict(relativePath));
      return new Uint8Array(buffer);
    },

    async readTextFile(relativePath) {
      return fs.readFile(resolveStrict(relativePath), "utf8");
    },

    async fileExists(relativePath) {
      try {
        await fs.stat(resolveStrict(relativePath));
        return true;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") {
          return false;
        }
        throw error;
      }
    },

    async deleteFile(relativePath) {
      await fs.rm(resolveStrict(relativePath), { force: true });
    },

    async listDir(relativePath = "") {
      return fs.readdir(resolveEntry(relativePath));
    },
  };
}

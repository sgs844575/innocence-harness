import sync, { constants } from "node:fs";
import { createHash } from "node:crypto";
import fs, { type FileHandle } from "node:fs/promises";
import path from "node:path";
import { changed, FileTargetChanged, verifyHandle, verifyTarget, type FileTarget } from "./path-binding";

const safeFlags = (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);

/** 只使用已比对过的实际文件句柄，读取期间被替换的结果不进入模型或预览库。 */
export async function readChecked<T>(
  target: FileTarget, signal: AbortSignal, read: (handle: FileHandle, size: number) => Promise<T>,
): Promise<T> {
  signal.throwIfAborted();
  if (target.info?.isDirectory()) throw new Error(`是目录不是文件：${target.absolute}`);
  const handle = await fs.open(target.physical, constants.O_RDONLY | safeFlags);
  try {
    const info = await handle.stat({ bigint: true });
    verifyHandle(target, info);
    signal.throwIfAborted();
    const result = await read(handle, Number(info.size));
    verifyHandle(target, await handle.stat({ bigint: true }));
    signal.throwIfAborted();
    return result;
  } finally {
    await handle.close();
  }
}

/** 每次只建缺失的一层。并发已有目录也必须重新证明它仍在同一条路径上。 */
export async function prepareParents(target: FileTarget, signal: AbortSignal): Promise<FileTarget> {
  const parts = target.relative.split("/");
  let current = target;
  while (current.nodes.length < parts.length) {
    signal.throwIfAborted();
    const dir = path.resolve(target.root, ...parts.slice(0, current.nodes.length));
    try {
      await fs.mkdir(dir);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
    const next = verifyTarget(current);
    if (next.nodes.length <= current.nodes.length) throw changed();
    current = next;
  }
  return current;
}

/** 只收回本次仍持有的空文件。同名换件、额外链接或已有内容均不删除。 */
function discardEmpty(file: string, fd: number) {
  try {
    const held = sync.fstatSync(fd, { bigint: true });
    if (!held.isFile() || held.ino === 0n || held.size !== 0n || held.nlink !== 1n) return;
    const current = sync.lstatSync(file, { bigint: true });
    if (current.isFile() && current.dev === held.dev && current.ino === held.ino &&
        current.birthtimeNs === held.birthtimeNs && current.size === 0n && current.nlink === 1n) {
      sync.unlinkSync(file);
    }
  } catch {
    // 无法再确认原件或路径已消失，保留原始失败原因。
  }
}

/** 独占打开即发布。最后一次检查到发布间不让出执行，避免临时文件进入项目监听。 */
async function createChecked(target: FileTarget, bytes: Buffer, signal: AbortSignal) {
  signal.throwIfAborted();
  let fd: number;
  try {
    fd = sync.openSync(target.absolute, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | safeFlags);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") throw new FileTargetChanged("EEXIST: the file already exists.");
    throw error;
  }
  try {
    const info = sync.fstatSync(fd, { bigint: true });
    if (info.size !== 0n) throw changed();
    verifyHandle(target, info, true);
    // 创建已经生效，中止不能把它拆成空文件和失败回执。只写入已核实的描述符。
    await new Promise<void>((resolve, reject) => {
      sync.writeFile(fd, bytes, error => error ? reject(error) : resolve());
    });
    return sync.fstatSync(fd, { bigint: true });
  } catch (error) {
    discardEmpty(target.absolute, fd);
    throw error;
  } finally {
    sync.closeSync(fd);
  }
}

/** 直接核对待写句柄中的原始字节。按位置分块读取，不能移动随后写入使用的文件指针。 */
async function verifyContents(handle: FileHandle, size: bigint, expected: string, signal: AbortSignal) {
  const digest = createHash("sha256");
  const buffer = Buffer.allocUnsafe(Math.min(Number(size), 128 * 1024));
  for (let offset = 0; offset < size;) {
    signal.throwIfAborted();
    const { bytesRead } = await handle.read(buffer, 0, Math.min(Number(size) - offset, buffer.length), offset);
    if (!bytesRead) throw changed();
    digest.update(buffer.subarray(0, bytesRead));
    offset += bytesRead;
  }
  if (digest.digest("hex") !== expected) throw changed();
}

/** 旧文件禁止打开时预先清空。缺失目标独占创建，不替换观察或确认期间新出现的文件。 */
export async function writeChecked(target: FileTarget, content: string, signal: AbortSignal, expected?: string) {
  signal.throwIfAborted();
  const bytes = Buffer.from(content, "utf8");
  const current = verifyTarget(target);
  if (!current.info) return createChecked(current, bytes, signal);
  if (current.info.isDirectory()) throw new Error("EISDIR: cannot write to a directory");
  if (!(current.info.mode & 0o222n)) throw new Error("EACCES: file is read-only");
  const flags = expected ? constants.O_RDWR : constants.O_WRONLY;
  const handle = await fs.open(current.absolute, flags | safeFlags).catch((error) => {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") throw changed();
    throw error;
  });
  try {
    const info = await handle.stat({ bigint: true });
    verifyHandle(current, info);
    if (expected) {
      await verifyContents(handle, info.size, expected, signal);
      verifyHandle(current, await handle.stat({ bigint: true }));
    }
    signal.throwIfAborted();
    await handle.writeFile(bytes);
    if (info.size > bytes.byteLength) await handle.truncate(bytes.byteLength);
    return await handle.stat({ bigint: true });
  } finally {
    await handle.close();
  }
}

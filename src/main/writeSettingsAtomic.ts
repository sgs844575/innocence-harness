import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";

/** 设置与凭据引用作为一个完整快照发布。临时文件由本次写入独占，同目录替换。 */
export async function writeSettingsAtomic(file: string, contents: string, beforePublish?: () => void): Promise<void> {
  await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const temporary = `${file}.${randomUUID()}.tmp`;
  const handle = await fs.open(temporary, "wx", 0o600);
  try {
    await handle.writeFile(contents, "utf8");
    await handle.sync();
    await handle.close();
    beforePublish?.();
    await fs.rename(temporary, file);
  } catch (error) {
    // 只清理由本次成功创建的文件，清理失败也保留最初的提交错误。
    if (handle.fd !== -1) await handle.close().catch(() => undefined);
    await fs.unlink(temporary).catch(() => undefined);
    throw error;
  }
}

import { realpath, stat } from "node:fs/promises";
import { resolve } from "node:path";

/** 供授权与连接共同核对实际目录的身份，仅用于本机比较。 */
export async function directory(root: string) {
  try {
    if (!root) return undefined;
    const resolved = await realpath(root);
    const info = await stat(resolved, { bigint: true });
    if (info.isDirectory()) return [resolve(root), resolved, String(info.dev), String(info.ino), String(info.birthtimeNs)];
  } catch { /* 无法核实目录时，每份订阅独占。 */ }
  return undefined;
}

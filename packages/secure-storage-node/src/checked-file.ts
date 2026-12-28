import fs from "node:fs/promises";
import path from "node:path";
import { isSafeRelativePath } from "./private-path.ts";

/** 逐段检查将读写的常规文件，允许缺失的路径，拒绝链接、联接点和特殊文件。 */
export async function checkedFilePath(root: string, relativePath: string): Promise<string> {
  const unsafe = () => new Error(`unsafe relative path: ${relativePath}`);
  if (!isSafeRelativePath(relativePath)) throw unsafe();
  const parts = relativePath.split("/");
  let resolved = root;
  for (let index = -1; index < parts.length; index++) {
    if (index >= 0) resolved = path.join(resolved, parts[index]!);
    let stat;
    try {
      stat = await fs.lstat(resolved);
    } catch (error) {
      if (index >= 0 && (error as NodeJS.ErrnoException).code === "ENOENT") break;
      throw error;
    }
    if (stat.isSymbolicLink() || !(index === parts.length - 1 ? stat.isFile() : stat.isDirectory())) throw unsafe();
  }
  return path.join(root, ...parts);
}

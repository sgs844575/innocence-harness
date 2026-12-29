import fs from "node:fs/promises";
import path from "node:path";
import { checkedFilePath } from "@innocenceharness/secure-storage-node";
import type { TaskApplyConflict, TaskApplyGuard } from "@innocenceharness/task-core";
import { sha256Bytes } from "./content-store.ts";
import { LIMITS, requireValid, type ReviewEntry } from "./turn-review-manifest.ts";
import { readTurnReviewBytes } from "./turn-review-bytes.ts";

async function stat(file: string) {
  try {
    return await fs.lstat(file, { bigint: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

interface ConflictReport {
  conflicts: readonly TaskApplyConflict[];
  touched: ReadonlySet<string>;
}

/** 同一项会在备份、重试、回滚时反复读取，仅按它最新的长度占用这一批的预算。 */
export function restoreGuard(root: string, files: readonly ReviewEntry[], touched: ReadonlySet<string>): TaskApplyGuard {
  const sizes = new Map(files.map((file) => [file.path, file.afterBytes]));
  let available = LIMITS.maxTurnBytes - files.reduce((total, file) => total + file.afterBytes, 0);
  return {
    async read(name) {
      const previous = sizes.get(name);
      requireValid(previous !== undefined);
      const bytes = await readTurnReviewBytes(root, name, available + previous);
      const size = bytes?.byteLength ?? 0;
      available += previous - size;
      sizes.set(name, size);
      return bytes;
    },
    async beforeReplace(name, first) {
      // 逐项回执确认下一条可写路径。重试同一项不放宽选择范围。
      requireValid(files[touched.size]?.path === name && first === (touched.size === 0));
    },
  };
}

/** 先固定现存目录身份，防止权限复核期间连同目标文件一起替换工作区或父目录。 */
export async function workspaceGuard(root: string, files: readonly ReviewEntry[], privateRoot: string) {
  const directories = new Map<string, { dev: bigint; ino: bigint }>();
  const parents = new Set([root]);
  for (const file of files) {
    const target = await checkedFilePath(root, file.path);
    const relative = path.relative(privateRoot, target);
    requireValid(relative === ".." || relative.startsWith(".." + path.sep) || path.isAbsolute(relative));
    const segments = file.path.split("/");
    let parent = root;
    for (const segment of segments.slice(0, -1)) {
      parent = path.join(parent, segment);
      parents.add(parent);
    }
  }

  async function checkParents() {
    requireValid(path.relative(root, await fs.realpath(root)) === "");
    for (const parent of parents) {
      const current = await stat(parent);
      const expected = directories.get(parent);
      if (!current && !expected && parent !== root) continue;
      requireValid(current && current.isDirectory() && !current.isSymbolicLink());
      if (expected) requireValid(current.dev === expected.dev && current.ino === expected.ino);
      else directories.set(parent, { dev: current.dev, ino: current.ino });
    }
  }
  await checkParents();

  return async function matches(
    projected: readonly ReviewEntry[], target: "original" | "end", report?: ConflictReport,
  ): Promise<boolean> {
    try {
      requireValid(projected.length === files.length && projected.every((item, index) => item.path === files[index].path));
      await checkParents();
      let remaining = LIMITS.maxTurnBytes;
      for (const file of projected) {
        const bytes = await readTurnReviewBytes(root, file.path, remaining);
        remaining -= bytes?.byteLength ?? 0;
        const actual = bytes === null ? null : sha256Bytes(bytes);
        if (actual === (target === "original" ? file.hash : file.afterHash)) continue;
        // 预检或写前发现手改，允许保留写入器未碰过且现场仍符合冲突回执的字节。
        if (report && !report.touched.has(file.path) && actual !== file.hash && report.conflicts.some((item) =>
          item.path === file.path && item.expected === file.afterHash && item.actual === actual)) continue;
        return false;
      }
      await checkParents();
      return true;
    } catch {
      return false;
    }
  };
}

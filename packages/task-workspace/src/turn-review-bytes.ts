import { constants } from "node:fs";
import fs from "node:fs/promises";
import { checkedFilePath } from "@innocenceharness/secure-storage-node";
import { resolveWorkspaceFile } from "./scanner.ts";
import { TURN_REVIEW_MAX_FILE_BYTES } from "./turn-review-types.ts";

export class TurnReviewReadError extends Error {
  constructor(readonly issue: "limit" | "ignored" | "changed" | "unverified") {
    super(issue);
  }
}

/** 仅读取受检查的常规文件。真实缺失与无法证实、超限、读取期间变化严格区分。 */
export async function readTurnReviewBytes(
  root: string, relative: string, maxBytes = TURN_REVIEW_MAX_FILE_BYTES,
): Promise<Buffer | null> {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) throw new TurnReviewReadError("limit");
  let absolute: string;
  try {
    resolveWorkspaceFile(root, relative);
    if (relative.includes(":")) throw new TurnReviewReadError("ignored");
    absolute = await checkedFilePath(root, relative);
  } catch {
    throw new TurnReviewReadError("ignored");
  }

  const changed = () => new TurnReviewReadError("changed");
  try {
    const original = await fs.lstat(absolute, { bigint: true }).catch((error) => {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    });
    if (!original) return null;
    if (!original.isFile() || original.nlink !== 1n) throw new TurnReviewReadError("ignored");
    if (original.size > BigInt(Math.min(maxBytes, TURN_REVIEW_MAX_FILE_BYTES))) throw new TurnReviewReadError("limit");
    const same = (info: typeof original) => info.isFile() && info.dev === original.dev && info.ino === original.ino &&
      info.nlink === 1n && info.size === original.size && info.mtimeNs === original.mtimeNs && info.ctimeNs === original.ctimeNs;
    const handle = await fs.open(absolute, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    try {
      if (!same(await handle.stat({ bigint: true }))) throw changed();
      // 固定最初的长度，避免读取期间文件持续追加导致无界分配。
      const data = Buffer.alloc(Number(original.size));
      for (let offset = 0; offset < data.length;) {
        const { bytesRead } = await handle.read(data, offset, data.length - offset, offset);
        if (!bytesRead) throw changed();
        offset += bytesRead;
      }
      if (!same(await handle.stat({ bigint: true })) ||
          !same(await fs.lstat(await checkedFilePath(root, relative), { bigint: true }))) throw changed();
      return data;
    } finally {
      await handle.close();
    }
  } catch (error) {
    if (error instanceof TurnReviewReadError) throw error;
    if ((error as NodeJS.ErrnoException).code === "ENOENT") throw changed();
    throw new TurnReviewReadError("unverified");
  }
}

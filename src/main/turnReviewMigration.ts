import fs from "node:fs/promises";
import path from "node:path";
import { checkedFilePath, openSecureStorage } from "@innocenceharness/secure-storage-node";
import { copyTurnReviewArchive } from "@innocenceharness/task-workspace";
import { deletedSessionIds } from "./sessionDeletion";
import { turnReviewDirectory } from "./turnReviewArchive";

async function activeKeys(sourceRoot: string, source: string): Promise<string[]> {
  const deleted = new Set(deletedSessionIds(sourceRoot).map((id) => path.basename(turnReviewDirectory(sourceRoot, id))));
  const names = await fs.readdir(source);
  return names.filter((name) => /^[a-f0-9]{64}$/.test(name) && !deleted.has(name)).sort();
}

/** 数据根切换前复核会话清单及各自的版本。排除已提交删除的会话与未决文件。 */
export async function copyTurnReviews(
  sourceRoot: string, targetRoot: string, defer?: (settle: (published: boolean) => Promise<void>) => void,
): Promise<void> {
  try {
    const source = path.join(sourceRoot, "turn-review");
    const target = path.join(targetRoot, "turn-review");
    await checkedFilePath(sourceRoot, "turn-review/.check");
    await checkedFilePath(targetRoot, "turn-review/temp/.check");
    const keys = await activeKeys(sourceRoot, source);
    const destination = await openSecureStorage(target, { dirs: [] });
    const checks = [];
    for (const name of keys) checks.push(await copyTurnReviewArchive(source, destination, name, defer));
    for (const check of checks) await check();
    if (JSON.stringify(keys) !== JSON.stringify(await activeKeys(sourceRoot, source))) throw new Error();
  } catch {
    throw new Error("Could not migrate private turn history");
  }
}

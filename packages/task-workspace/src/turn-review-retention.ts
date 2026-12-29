import type { TurnReviewLimits } from "./turn-review-types.ts";
import { expire, requireValid, type ReviewCheckpoint } from "./turn-review-manifest.ts";

/** 共享字节只能计入一次，同一对象若被声明为不同长度则不能据此回收。 */
export function references(snapshots: readonly ReviewCheckpoint[]): Map<string, number> {
  const result = new Map<string, number>();
  function add(hash: string | null, size: number) {
    if (!hash) return;
    requireValid(!result.has(hash) || result.get(hash) === size);
    result.set(hash, size);
  }
  for (const snapshot of snapshots) {
    for (const file of snapshot.files) {
      add(file.hash, file.beforeBytes);
      add(file.afterHash, file.afterBytes);
    }
  }
  return result;
}

/** 按持久化顺序保留最新的连续区间。过期提示自身也有数量上限。 */
export function retentionPlan(snapshots: readonly ReviewCheckpoint[], limits: TurnReviewLimits) {
  const newestFirst = [...snapshots].sort((a, b) => b.sequence - a.sequence);
  const keep = new Set<string>();
  const drop: ReviewCheckpoint[] = [];
  const replace: ReviewCheckpoint[] = [];
  let bytes = 0;
  let retained = 0;
  let expired = 0;
  let full = false;
  for (const snapshot of newestFirst) {
    if (!snapshot.expired && !full) {
      const refs = references([snapshot]);
      let extra = 0;
      for (const [hash, size] of refs) if (!keep.has(hash)) extra += size;
      if (retained < limits.maxSnapshots && bytes + extra <= limits.maxObjectBytes) {
        for (const hash of refs.keys()) keep.add(hash);
        bytes += extra;
        retained++;
        continue;
      }
      full = true;
    }
    if (++expired > limits.maxExpired) drop.push(snapshot);
    else if (!snapshot.expired) replace.push(expire(snapshot));
  }
  return { keep, drop, replace };
}

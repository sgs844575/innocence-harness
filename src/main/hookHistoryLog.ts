import type { HookHistoryRow } from "../shared/hookHistoryIpc";

const SESSION_LIMIT = 256;
const FINISHED_PER_SESSION = 100;
const TOTAL_FINISHED = 4096;
const TOTAL_RUNNING = 512;

interface Bucket {
  createdAt: number;
  rows: Map<string, HookHistoryRow>;
}

/** 序号是进程内唯一的稳定标记，用来区分同毫秒开始的多次执行。 */
const recent = (a: HookHistoryRow, b: HookHistoryRow) =>
  b.startedAt - a.startedAt || Number(b.id) - Number(a.id);
function oldestFinished(rows: Iterable<HookHistoryRow>) {
  let oldest: HookHistoryRow | undefined;
  for (const row of rows) {
    if (row.status !== "run" && (!oldest || recent(row, oldest) > 0)) oldest = row;
  }
  return oldest;
}

/** 应用级有界内存。活动会话过多时只放弃记录，不中断任何执行。 */
export class HookHistoryLog {
  private readonly buckets = new Map<string, Bucket>();
  private running = 0;
  private finished = 0;

  entries() { return this.buckets.entries(); }
  get(sessionId: string, id: string) { return this.buckets.get(sessionId)?.rows.get(id); }

  rows(sessionId: string): HookHistoryRow[] {
    const bucket = this.buckets.get(sessionId);
    return bucket ? Array.from(bucket.rows.values()).sort((a, b) =>
      Number(b.status === "run") - Number(a.status === "run") || recent(a, b)) : [];
  }

  drop(sessionId: string) {
    const bucket = this.buckets.get(sessionId);
    if (!bucket) return;
    for (const row of bucket.rows.values()) {
      if (row.status === "run") this.running--;
      else this.finished--;
    }
    this.buckets.delete(sessionId);
  }

  private remove(sessionId: string, row: HookHistoryRow) {
    const bucket = this.buckets.get(sessionId);
    if (row.status === "run" || !bucket?.rows.delete(row.id)) return;
    this.finished--;
    if (!bucket.rows.size) this.buckets.delete(sessionId);
  }

  clear(sessionId: string, tokens: Set<string>) {
    const bucket = this.buckets.get(sessionId);
    let count = 0;
    if (bucket) for (const row of bucket.rows.values()) {
      if (row.clearToken && tokens.has(row.clearToken)) {
        this.remove(sessionId, row);
        count++;
      }
    }
    return count;
  }

  insert(sessionId: string, createdAt: number, row: HookHistoryRow) {
    if (row.status === "run" && this.running >= TOTAL_RUNNING) return false;
    let bucket = this.buckets.get(sessionId);
    if (bucket && bucket.createdAt !== createdAt) {
      this.drop(sessionId);
      bucket = undefined;
    }
    if (!bucket && this.buckets.size >= SESSION_LIMIT) {
      for (const [id, old] of this.buckets) {
        if ([...old.rows.values()].every(entry => entry.status !== "run")) {
          this.drop(id);
          break;
        }
      }
      if (this.buckets.size >= SESSION_LIMIT) return false;
    }
    // 会话按最近一次新执行排序。只刷新状态或读取不刷新淘汰优先级。
    bucket ??= { createdAt, rows: new Map() };
    this.buckets.delete(sessionId);
    this.buckets.set(sessionId, bucket);
    bucket.rows.set(row.id, row);
    if (row.status === "run") this.running++;
    else this.retain(sessionId, bucket);
    return true;
  }

  finish(sessionId: string, row: HookHistoryRow) {
    const bucket = this.buckets.get(sessionId);
    if (bucket?.rows.get(row.id) !== row || row.status === "run") return;
    this.running--;
    this.retain(sessionId, bucket);
  }

  private retain(sessionId: string, bucket: Bucket) {
    this.finished++;
    if (bucket.rows.size > FINISHED_PER_SESSION) {
      const completed = [...bucket.rows.values()].filter(item => item.status !== "run");
      if (completed.length > FINISHED_PER_SESSION) this.remove(sessionId, oldestFinished(completed)!);
    }
    if (this.finished <= TOTAL_FINISHED) return;
    let earliest: HookHistoryRow | undefined;
    let owner = "";
    for (const [id, other] of this.buckets) {
      const candidate = oldestFinished(other.rows.values());
      if (candidate && (!earliest || recent(candidate, earliest) > 0)) {
        earliest = candidate;
        owner = id;
      }
    }
    if (earliest) this.remove(owner, earliest);
  }

  dispose() {
    this.buckets.clear();
    this.running = this.finished = 0;
  }
}

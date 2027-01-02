import { randomUUID } from "node:crypto";
import { setImmediate } from "node:timers/promises";
import type { Session } from "../../shared/ipc";
import type { SearchHit, SearchPage, SearchRequest, SessionSearchApi } from "../../shared/sessionSearchIpc";
import { isSessionArchived, readableSession } from "../sessions";
import { candidates, revision, sources, type Scan, type SearchOptions, type SearchText } from "./sources";
import { digest, hitAt, matchAt, positions } from "./text";

const sourcesAllowed = new Set(["title", "message", "tool", "attachment"]);
const pageSize = 12;
const stale = (): SearchPage => ({ hits: [], partial: false, stale: true });
const invalid = () => new Error("Invalid search request.");

function queryOf(value: string): string {
  if (typeof value !== "string" || value.includes("\0")) throw invalid();
  const query = value.trim();
  if (query.length > 512) throw invalid();
  return query;
}

function validTarget(hit: SearchHit): boolean {
  const index = (n: unknown) => typeof n === "number" && Number.isSafeInteger(n) && n >= 0;
  return !!hit && typeof hit.sessionId === "string" && !!hit.sessionId && hit.sessionId.length <= 255 &&
    typeof hit.key === "string" && /^[0-9a-f]{64}$/.test(hit.key) && sourcesAllowed.has(hit.source) &&
    index(hit.offset) && index(hit.matchNo) && hit.matchNo !== 0 &&
    (hit.source === "title" ? hit.messageIndex === undefined && hit.partIndex === undefined :
      index(hit.messageIndex) && index(hit.partIndex)) &&
    (hit.source === "attachment" ? index(hit.representationIndex) : hit.representationIndex === undefined);
}

interface Item { hit: SearchHit; verify: SearchText["current"] }

async function* matches(scan: Scan, rows: Session[], query: string): AsyncGenerator<Item> {
  for (const [i, row] of rows.entries()) {
    if (i % 32 === 0) await setImmediate(undefined, { signal: scan.signal });
    try {
      for await (const { text, identity, address, current } of sources(row, scan)) {
        for await (const { offset, match, matchNo } of positions(text, query, scan.signal)) {
          yield { hit: hitAt(address, identity, text, offset, match, matchNo), verify: current };
        }
      }
    } catch {
      scan.signal.throwIfAborted();
      scan.partial = true;
    }
  }
}

interface PageState {
  controller: AbortController;
  query: string;
  scan: Scan;
  snapshot: string;
  iterator: AsyncGenerator<Item>;
  cursor?: string;
  pending?: Item;
}

// 首次打开冷会话会校正索引中的条数。是否改动以会话活动、实际消息和转录版本为准。
const revisionOf = (rows: Session[]) => digest(rows.map(revision).join("\n"));

/** 仅保留一批后的首个命中及当前生成器，不缓存所有命中或把全库消息发送给窗口。 */
async function page(state: PageState): Promise<SearchPage> {
  if (state.pending && (revisionOf(candidates()) !== state.snapshot || !await state.pending.verify())) return stale();
  const hits: SearchHit[] = [];
  const checks = new Set<SearchText["current"]>();
  while (hits.length <= pageSize) {
    state.scan.signal.throwIfAborted();
    const next = state.pending ?? (await state.iterator.next()).value;
    if (!next) break;
    state.pending = undefined;
    checks.add(next.verify);
    if (hits.length === pageSize) {
      state.pending = next;
      break;
    }
    hits.push(next.hit);
  }
  for (const check of checks) if (!await check()) return stale();
  if (revisionOf(candidates()) !== state.snapshot) return stale();
  if (state.scan.partial && !state.scan.read) return { hits: [], partial: false, failed: true };
  if (state.pending) state.cursor = randomUUID();
  return { hits, partial: state.scan.partial, ...(state.cursor && { cursor: state.cursor }) };
}

/** 每个窗口独享一次查询和一次定位。定位不消费游标，取消或换词时中止两者。 */
export function createSessionSearch(options: SearchOptions = {}): SessionSearchApi {
  let active: PageState | undefined;
  let verification: AbortController | undefined;

  async function stop() {
    verification?.abort();
    verification = undefined;
    const previous = active;
    active = undefined;
    if (previous) {
      previous.controller.abort();
      await previous.iterator.return(undefined);
    }
  }

  return {
    cancelSessionSearch: stop,
    async searchSessions(request: SearchRequest) {
      const query = queryOf(request?.query);
      const { filter, cursor } = request;
      if (filter !== "all" && !sourcesAllowed.has(filter)) throw invalid();
      if (cursor !== undefined) {
        if (typeof cursor !== "string" || !cursor || !active || active.cursor !== cursor ||
            active.query !== query || active.scan.filter !== filter) return stale();
      } else {
        void stop();
        if (!query) return { hits: [], partial: false };
        const controller = new AbortController();
        const scan: Scan = { ...options, filter, signal: controller.signal, partial: false };
        const rows = candidates();
        active = { controller, query, scan, snapshot: revisionOf(rows), iterator: matches(scan, rows, query) };
      }
      const state = active;
      state.cursor = undefined;
      try {
        const result = await page(state);
        if (state !== active) return stale();
        if (!result.cursor) {
          active = undefined;
          await state.iterator.return(undefined);
        }
        return result;
      } catch {
        if (state !== active || state.scan.signal.aborted) return stale();
        active = undefined;
        await state.iterator.return(undefined);
        return { hits: [], partial: true, stale: true };
      }
    },
    async verifySearchHit(input: string, hit: SearchHit) {
      verification?.abort();
      const controller = new AbortController();
      verification = controller;
      try {
        const query = queryOf(input);
        if (!query || !validTarget(hit)) return null;
        const row = readableSession(hit.sessionId);
        if (!row || row.aux || isSessionArchived(row.id)) return null;
        const scan: Scan = { ...options, filter: hit.source, signal: controller.signal, partial: false };
        for await (const { text, address, identity, current } of sources(row, scan, hit)) {
          const match = matchAt(text, query, hit.offset);
          if (!match) return null;
          const actual = hitAt(address, identity, text, hit.offset, match, hit.matchNo!);
          if (actual.key === hit.key && await current() && !controller.signal.aborted) return actual;
        }
        return null;
      } catch {
        return null;
      } finally {
        if (verification === controller) verification = undefined;
      }
    },
  };
}

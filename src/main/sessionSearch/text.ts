import { createHash } from "node:crypto";
import { setImmediate } from "node:timers/promises";
import type { SearchHit } from "../../shared/sessionSearchIpc";

// 先在完整原文中遮盖凭据，再裁剪窗口。等长哨兵保留原文的 UTF-16 坐标且不可被查询。
const hidden = (value: string) => "\0".repeat(value.length);
const protectedField = /(?:\b[\w-]{0,48}(?:token|secret|password|passwd|credential|authorization|api[_-]?key|cookie|private[_-]?key)|\bkey|密码|密钥|令牌|凭据)["']?\s*[:=：]\s*(?:(?:bearer|basic)\s+)?(?:"[^"\n]*"?|'[^'\n]*'?|[^\s,;]+)/giu;
const protectedValue = /\b(?:bearer|basic)\s+[^\s,;]+|\b[a-z][a-z0-9+.-]{0,31}:\/\/[^/\s]+@[^\s]+|\bhttps?:\/\/[^\s?#]+[?#][^\s]*|\b(?:sk|pk)-[A-Za-z0-9_-]{12,}|\beyJ[\w-]+\.[\w-]+\.[\w-]+/giu;

export function visibleText(text: string): string {
  return text.replace(protectedField, hidden).replace(protectedValue, hidden);
}

function display(text: string): string {
  return text.replace(/\0+/gu, "•••");
}

export function brief(text: string, max = 128): string {
  const value = display(visibleText(text));
  return value.length > max ? value.slice(0, max) + "…" : value;
}

export function digest(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

export type Address = Omit<SearchHit, "key" | "offset" | "matchNo" | "before" | "match" | "after">;

function literal(query: string, flags: string) {
  return new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), flags);
}

export function hitAt(
  address: Address, identity: string, text: string, offset: number, match: string, matchNo: number,
): SearchHit {
  const end = offset + match.length;
  const left = Math.max(0, offset - 52);
  const right = Math.min(text.length, end + 68);
  return {
    ...address, offset, match, matchNo,
    key: digest(JSON.stringify([identity, address, offset, match, matchNo])),
    before: (left ? "…" : "") + display(text.slice(left, offset)),
    after: display(text.slice(end, right)) + (right < text.length ? "…" : ""),
  };
}

export function matchAt(text: string, query: string, offset: number): string | undefined {
  const pattern = literal(query, "iuy");
  pattern.lastIndex = offset;
  const result = pattern.exec(text);
  return result?.index === offset ? result[0] : undefined;
}

/** 延迟逐个返回命中，避免重复词在长工具结果上创建与出现次数等量的对象。 */
export async function* positions(text: string, query: string, signal: AbortSignal) {
  const pattern = literal(query, "giu");
  let ordinal = 0;
  let next = 0;
  const stride = 128 * 1024;
  for (let start = 0; start < text.length; start += stride) {
    if (start) await setImmediate(undefined, { signal });
    const chunk = text.slice(start, start + stride + query.length - 1);
    pattern.lastIndex = next - start;
    let result;
    while ((result = pattern.exec(chunk)) && result.index < stride) {
      signal.throwIfAborted();
      yield { offset: start + result.index, match: result[0], matchNo: ++ordinal };
      next = start + pattern.lastIndex;
    }
    next = Math.max(next, start + stride);
  }
}

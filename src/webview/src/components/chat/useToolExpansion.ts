import { useCallback, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type RefObject } from "react";
import type { SearchHit } from "../../../../shared/sessionSearchIpc";
import { groupToolRows, type ToolGroupCategory, type ToolGroupingOptions } from "./toolGrouping";
import type { ToolRowModel } from "./toolRows";

/** 由上层先确定目标会话、消息和段。仅允许定位本段中唯一的调用键。 */
export interface ToolRowTarget {
  rowKey: string;
  returnToConflict?: boolean;
  sequence: number | string;
  searchHit?: SearchHit;
  query?: string;
}

export interface ToolEntry { key: string; row: ToolRowModel }
export interface ToolGroup {
  id: string;
  category: ToolGroupCategory;
  entries: ToolEntry[];
}
export type ToolDestination = "result" | "approval";
export interface ToolFocus {
  where: ToolDestination;
  searchHit?: SearchHit;
  ref: RefObject<HTMLDivElement | null>;
  query?: string;
}

export function escapeTool(event: KeyboardEvent) {
  return event.key === "Escape" && !event.defaultPrevented && !event.repeat && !event.nativeEvent.isComposing &&
    event.keyCode !== 229 && event.currentTarget.contains(event.target as Node) &&
    !(event.target instanceof Element && event.target.matches("mark[data-search-current]"));
}

function identity(row: ToolRowModel) {
  if (row.rowKey) return "row:" + row.rowKey;
  if (row.invocationId) return "call:" + row.invocationId;
}

function timeline(rows: ToolRowModel[], grouping?: ToolGroupingOptions): (ToolEntry | ToolGroup)[] {
  // 旧档缺少唯一编号时保留每个独立位置，不能让复用调用编号的两行共用开合状态。
  const counts = new Map<string, number>();
  for (const row of rows) {
    const key = identity(row);
    if (key) counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  let index = 0;
  const entry = (row: ToolRowModel): ToolEntry => {
    const current = index++;
    const key = identity(row);
    return { row, key: key && counts.get(key) === 1 ? key : "position:" + current + ":" + row.id };
  };
  if (!grouping) return rows.map(entry);
  return groupToolRows(rows, grouping).map(item => {
    if (item.kind === "row") return entry(item.row);
    const entries = item.rows.map(entry);
    const first = entries[0]!;
    const id = first.key.startsWith("row:") ? item.id : "legacy:" + item.category + ":" + first.key;
    return { id, category: item.category, entries };
  });
}

interface Location { key: string; group?: string; where: ToolDestination; target?: ToolRowTarget }

/** 流中追加后，原单行可能被移入新组。仅在原焦点随该行卸载时，归还到同一调用或它的组头。 */
function useRowFocus(root: RefObject<HTMLDivElement | null>, items: (ToolEntry | ToolGroup)[]) {
  const previous = useRef<{ key: string; selector: string }>(undefined);
  const rowRef = useCallback((node: HTMLElement | null) => {
    const key = node?.dataset.rowKey;
    if (!node || !key) return;
    return () => {
      const focused = document.activeElement;
      if (!focused || !node.contains(focused)) return;
      const selector = focused.closest(".tool-row-file") ? ".tool-row-file" :
        focused.closest(".tool-row-result") ? ".tool-row-result" :
        focused.closest(".tool-approval") ? ".tool-approval" : ".tool-row-toggle";
      previous.current = { key, selector };
    };
  }, []);
  useLayoutEffect(() => {
    const last = previous.current;
    previous.current = undefined;
    if (!last || document.activeElement !== document.body || !root.current) return;
    const rows = Array.from(root.current.querySelectorAll<HTMLElement>(".tool-row[data-row-key]"))
      .filter(node => node.dataset.rowKey === last.key);
    if (rows.length > 1) return;
    const row = rows[0];
    const group = items.find(item => "entries" in item && item.entries.some(entry => entry.key === "row:" + last.key));
    const parent = group && "entries" in group && Array.from(root.current.querySelectorAll<HTMLElement>(".tool-group"))
      .find(node => node.dataset.groupId === group.id);
    const focus = row?.querySelector<HTMLElement>(last.selector) ?? row?.querySelector<HTMLElement>(".tool-row-toggle") ??
      (parent && parent.querySelector<HTMLElement>(".tool-group-toggle"));
    if (focus && !focus.closest("[hidden], [inert]")) focus.focus({ preventScroll: true });
  });
  return rowRef;
}

/** 原行与组分别保存手动开合；单行刚被后续调用并入组时，已打开的回执继续可见。 */
export function useToolExpansion(rows: ToolRowModel[], grouping?: ToolGroupingOptions, target?: ToolRowTarget) {
  const items = useMemo(() => timeline(rows, grouping), [rows, grouping]);
  const [groups, setGroups] = useState(new Map<string, boolean>());
  const [results, setResults] = useState(new Map<string, boolean>());
  const [location, setLocation] = useState<Location>();
  const focusRef = useRef<HTMLDivElement>(null);
  const root = useRef<HTMLDivElement>(null);
  const rowRef = useRowFocus(root, items);
  const seen = useRef<ToolRowTarget | undefined>(undefined);

  const expand = (id: string, open: boolean) => {
    setGroups(current => new Map(current).set(id, open));
    if (!open && location?.group === id) setLocation(undefined);
  };
  const toggle = (key: string, open: boolean, group?: string) => {
    // 从单条继承的展开状态应与组内回执各自独立。
    if (group !== undefined && !groups.has(group)) expand(group, true);
    setResults(current => new Map(current).set(key, open));
    if (!open && location?.key === key) setLocation(undefined);
  };
  const reveal = (key: string, group: string | undefined, where: ToolDestination, source?: ToolRowTarget) => {
    if (group !== undefined) expand(group, true);
    toggle(key, true);
    setLocation({ key, group, where, target: source });
  };

  useLayoutEffect(() => {
    if (!target) { seen.current = undefined; return; }
    if (!target.rowKey || (seen.current?.sequence === target.sequence && seen.current.rowKey === target.rowKey) ||
        root.current?.closest("[hidden], [inert]")) return;
    const key = "row:" + target.rowKey;
    for (const item of items) {
      const group = "entries" in item;
      const entry = group ? item.entries.find(candidate => candidate.key === key) : item.key === key ? item : null;
      if (!entry) continue;
      seen.current = target;
      if (target.searchHit) {
        // 搜索只临时展开这一条；切换命中时恢复原先手动开合的结果。
        setLocation({ key, group: group ? item.id : undefined, where: "result", target });
        break;
      }
      if (entry.row.verbKey === "tool.verb.task") {
        // 独立任务只能定位到原按钮，不触发打开、停止或审批。
        const node = Array.from(root.current?.querySelectorAll<HTMLElement>(".tool-row[data-row-key]") ?? [])
          .find(el => el.dataset.rowKey === target.rowKey);
        const button = node?.querySelector<HTMLElement>(".task-run-link button") ?? node;
        button?.focus({ preventScroll: true });
        button?.scrollIntoView?.({ block: "center", inline: "nearest" });
        break;
      }
      reveal(key, group ? item.id : undefined, "result", target);
      break;
    }
  });

  useLayoutEffect(() => {
    const result = focusRef.current;
    if (!location || location.target?.searchHit || !result || result.closest("[hidden], [inert]")) return;
    const origin = location.target?.returnToConflict ? result.querySelector<HTMLElement>("[data-testid=file-write-locate]") : null;
    (origin ?? result).focus({ preventScroll: true });
    (result.querySelector("mark") ?? result).scrollIntoView?.({ block: "center", inline: "nearest" });
  }, [location]);

  const current = !location?.target || (location.target.rowKey === target?.rowKey && location.target.sequence === target.sequence)
    ? location : undefined;
  const search = current?.target?.searchHit && current;
  return {
    root, rowRef, items, expand, toggle, reveal,
    open: (group: ToolGroup) => search?.group === group.id || (groups.get(group.id) ?? group.entries.some(entry => results.get(entry.key))),
    result: (entry: ToolEntry) => search?.key === entry.key ? true : results.get(entry.key),
    located: (group: ToolGroup) => current?.group === group.id,
    focus: (entry: ToolEntry): ToolFocus | undefined => current?.key === entry.key
      ? { where: current.where, ref: focusRef, query: current.target?.query, searchHit: current.target?.searchHit } : undefined,
  };
}

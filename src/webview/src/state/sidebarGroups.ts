export interface SidebarPinModel<T> {
  pinned: T[];
  rest: T[];
}

/** 仅在按项目视图调用：把置顶会话剥离到全局分区。分组/时间线视图不调用。 */
export function partitionPinned<T extends { id: string }>(
  rows: readonly T[],
  pinned: Readonly<Record<string, boolean>>,
): SidebarPinModel<T> {
  const model: SidebarPinModel<T> = { pinned: [], rest: [] };
  for (const row of rows) {
    if (pinned[row.id] === true) model.pinned.push(row);
    else model.rest.push(row);
  }
  return model;
}

/** 项目下默认显示前 limit 条；keepId 不在其中时追加，确保当前会话可见。 */
export function visibleSlice<T extends { id: string }>(
  rows: readonly T[],
  expanded: boolean,
  limit = 3,
  keepId?: string,
): { rows: T[]; showMore: boolean } {
  if (expanded) return { rows: [...rows], showMore: false };
  const count = Math.max(0, Math.floor(limit));
  const visible = rows.slice(0, count);
  const showMore = rows.length > count;
  if (keepId !== undefined && showMore && !visible.some((row) => row.id === keepId)) {
    const kept = rows.find((row) => row.id === keepId);
    if (kept) visible.push(kept);
  }
  return { rows: visible, showMore };
}

export type SidebarRowSlot = "running" | "pin" | "unread" | "empty";

/** 任务行状态槽优先级：运行中 > 图钉 > 未读 > 空。 */
export function rowSlot(i: {
  running: boolean;
  pinned: boolean;
  unread: boolean;
}): SidebarRowSlot {
  if (i.running) return "running";
  if (i.pinned) return "pin";
  if (i.unread) return "unread";
  return "empty";
}

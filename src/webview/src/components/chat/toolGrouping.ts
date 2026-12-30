import type { ChatPermissionEvent, HarnessSettings } from "../../../../shared/ipc";
import { validToolId } from "../../../../shared/toolIdentity";
import { extensionInvocation, type ToolQuestionLocation } from "../../state/childToolQuestions";
import { verbKeyFor } from "./toolIdentityView";
import type { ToolRowModel } from "./toolRows";

export type ToolGroupCategory = "explore" | "terminal" | "changes" | "repeated";

export interface ToolGroupingOptions {
  explore: boolean;
  terminal: boolean;
  changes: boolean;
  repeated?: boolean;
}

export interface StreamDisplayOptions {
  aggregateResponse?: boolean;
  showThinking: boolean;
  showTodos: boolean;
  grouping: ToolGroupingOptions;
  /** 会话正文按消息隔离，子轨迹只使用已核实的当前运行集合。 */
  pendingByMessage?: ReadonlyMap<string, ReadonlySet<string>>;
  pendingInvocations?: ReadonlySet<string>;
}

interface PendingScope {
  sessionId?: string;
  childId?: string;
  permissions?: readonly ChatPermissionEvent[];
  question?: ToolQuestionLocation | null;
}

/** 偏好兼容由设置读取层负责。原卡按所属轨迹和真实调用号隔离，绝不按名称猜测。 */
export function streamDisplayFromSettings(
  settings: HarnessSettings | null | undefined,
  scope?: PendingScope,
): StreamDisplayOptions {
  const display: StreamDisplayOptions = {
    aggregateResponse: settings?.aggregateResponse === true,
    showThinking: settings?.showThinking !== false,
    showTodos: settings?.showTodos !== false,
    grouping: {
      explore: settings?.groupExploreTools !== false,
      terminal: settings?.groupTerminalCommands !== false,
      changes: settings?.groupFileChanges !== false,
      repeated: settings?.groupRepeatedTools !== false,
    },
  };
  if (!validToolId(scope?.sessionId) || (!scope.permissions?.length && !scope.question)) return display;
  const { sessionId, childId, permissions, question } = scope;
  const pending = new Set<string>();
  const byMessage = new Map<string, Set<string>>();
  const add = (request: Pick<ChatPermissionEvent, "sessionId" | "messageId" | "origin" | "invocationId">) => {
    const { origin, invocationId, messageId } = request;
    if (request.sessionId !== sessionId || !validToolId(invocationId)) return;
    if (childId !== undefined) {
      if (validToolId(childId) && origin?.kind === "subagent" && origin.childId === childId) pending.add(invocationId);
      return;
    }
    if (!validToolId(messageId) || (origin?.kind !== "main" && origin?.kind !== "background") || origin.childId) return;
    const calls = byMessage.get(messageId) ?? new Set<string>();
    calls.add(invocationId);
    byMessage.set(messageId, calls);
  };
  permissions?.forEach(add);
  if (question && extensionInvocation(question)) add(question);
  if (pending.size) display.pendingInvocations = pending;
  if (byMessage.size) display.pendingByMessage = byMessage;
  return display;
}

export function applyPendingBoundaries(rows: ToolRowModel[], pending?: ReadonlySet<string>): ToolRowModel[] {
  if (!pending?.size) return rows;
  return rows.map((row) => (row.running || row.waiting) && row.invocationId && pending.has(row.invocationId)
    ? { ...row, standalone: true } : row);
}

/** 分组依据与动作展示一致。命令无论是否只读都在这里归组，不参与权限判断。 */
export function categoryForRow(row: ToolRowModel): ToolGroupCategory | undefined {
  if (row.standalone || !validToolId(row.toolName) || row.toolName === "plan_submit") return undefined;
  switch (verbKeyFor(row.toolName)) {
    case "tool.verb.read":
    case "tool.verb.glob":
    case "tool.verb.grep": return "explore";
    case "tool.verb.write":
    case "tool.verb.edit": return "changes";
    case "tool.verb.bash": return "terminal";
    case "tool.verb.default": return "repeated";
    default: return undefined;
  }
}

export type ToolDisplayItem =
  | { kind: "row"; row: ToolRowModel }
  | { kind: "group"; id: string; category: ToolGroupCategory; rows: ToolRowModel[] };

/** 只看连续的调用，不以回执先后或回执是否包含审批、预览来重新划分。 */
export function groupToolRows(rows: readonly ToolRowModel[], options: ToolGroupingOptions): ToolDisplayItem[] {
  const items: ToolDisplayItem[] = [];
  for (let start = 0; start < rows.length;) {
    const row = rows[start]!;
    const category = categoryForRow(row);
    let end = start + 1;
    if (category && options[category] !== false) {
      while (end < rows.length && categoryForRow(rows[end]!) === category
        && (category !== "repeated" || rows[end]!.toolName === row.toolName)) end += 1;
    }
    if (category && end > start + 1) {
      const id = category + ":" + (row.rowKey ?? row.invocationId ?? row.id);
      items.push({ kind: "group", id, category, rows: rows.slice(start, end) });
    } else {
      items.push({ kind: "row", row });
    }
    start = end;
  }
  return items;
}

/** 隐藏待办仍是硬分隔。只返回非空调用段，不给被隐藏的行留占位。 */
export function visibleToolSegments(rows: readonly ToolRowModel[], showTodos = true): ToolRowModel[][] {
  if (showTodos) return rows.length ? [rows.slice()] : [];
  const segments: ToolRowModel[][] = [];
  let start = 0;
  for (let i = 0; i < rows.length; i++) {
    if (rows[i]!.toolName !== "TodoWrite") continue;
    if (start < i) segments.push(rows.slice(start, i));
    start = i + 1;
  }
  if (start < rows.length) segments.push(rows.slice(start));
  return segments;
}

import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { ExecutionScope } from "@innocenceharness/harness-tools";
import type { FileWriteActivity } from "@innocenceharness/tools-fs";
import type { ChatMessage, LiveSubagent, Session, SubagentHistoryEntry } from "../shared/ipc";
import { writeDisplayPath, type WriteActor, type WriteRecord, type WriteSnapshot } from "../shared/fileWrites";
import { sessionDisplayLabel } from "./sessionDisplayLabel";

interface Route {
  sessionId: string;
  routeId: string;
  taskId?: string;
}
type Chat = Pick<Session, "id" | "createdAt" | "title" | "aux"> & { messages: readonly ChatMessage[] };
interface Ports {
  session(id: string): Chat | undefined;
  archived(id: string): boolean;
  workspace(route: Route): string | undefined;
  canNavigate(route: Route): boolean;
  runs(): readonly LiveSubagent[];
  history(id: string): readonly SubagentHistoryEntry[];
  changed(snapshot: WriteSnapshot): void;
}

interface Binding { route: Route; root: string; born: number }
interface Source {
  binding: Binding;
  tool: string;
  actor: WriteActor;
}
interface Entry {
  kind: WriteRecord["kind"];
  relative: string;
  source: Source;
  owner?: Source;
}

const RECEIPT_LIMIT = 128;
const identifier = (value: unknown): value is string =>
  typeof value === "string" && /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(value);

/** 只在用户点击时检查目标是否还能定位；不为每个写入事件反复读取历史。 */
function reachable(source: Source, session: Chat, ports: Ports) {
  const { invocationId, sessionId, parentInvocationId, childId } = source.actor;
  if (session.aux || !ports.canNavigate(source.binding.route)) return false;
  if (!parentInvocationId) {
    let count = 0;
    for (const message of session.messages) {
      for (const part of message.parts) {
        if (part.type !== "toolCall" || part.invocationId !== invocationId) continue;
        if (++count > 1 || part.toolName !== source.tool || message.role !== "assistant") return false;
      }
    }
    return count === 1;
  }
  if (!childId) return false;
  const runs = ports.runs().filter(run => run.parentSessionId === sessionId &&
    (run.parentInvocationId === parentInvocationId || run.childId === childId));
  if (runs.length) return runs.length === 1 && runs[0]!.childId === childId && runs[0]!.parentInvocationId === parentInvocationId;
  const calls = ports.history(sessionId).filter(({ event }) => event.parentSessionId === sessionId &&
    event.tool?.phase === "call" && event.tool.invocationId === invocationId);
  return calls.length === 1 && calls[0]!.event.childId === childId &&
    calls[0]!.event.parentInvocationId === parentInvocationId && calls[0]!.event.tool?.name === source.tool;
}

/** 每个宿主共享实际租约；历史只保留少量受阻回执，既不持久化，也不决定能否重试。 */
export function createFileWriteHost(ports: Ports) {
  const writeLeases = new Map<string, ExecutionScope>();
  const active = new Map<ExecutionScope, Entry>();
  const blocked: Entry[] = [];
  // 写入前的最终核验失败时，工具会先释放再投递变化回执。两者仍是同一次调用。
  const finished = new WeakMap<ExecutionScope, Source>();
  const recorded = new WeakSet<ExecutionScope>();
  let published: WriteSnapshot = { revision: 0, records: [] };
  let disposed = false;

  function session(binding: Binding) {
    const { route, born, root } = binding;
    const chat = ports.session(route.sessionId);
    const current = chat && ports.workspace(route);
    return chat?.id === route.sessionId && chat.createdAt === born && !ports.archived(chat.id) &&
      current && !path.relative(current, root) ? chat : undefined;
  }

  function sourceFor(binding: Binding, scope: ExecutionScope): Source | undefined {
    const { invocationId, sessionId, routeId, taskId, parentInvocationId, toolName } = scope;
    const { route } = binding;
    if (!identifier(invocationId) || (toolName !== "Write" && toolName !== "Edit") ||
        sessionId !== route.sessionId || routeId !== route.routeId || taskId !== route.taskId ||
        (parentInvocationId !== undefined && !identifier(parentInvocationId))) return;
    const chat = session(binding);
    if (!chat) return;
    const actor: WriteActor = {
      sessionId, createdAt: binding.born, invocationId, title: sessionDisplayLabel(chat.title) ?? sessionId,
      routeId, ...(taskId && { taskId }),
    };
    if (parentInvocationId) {
      actor.parentInvocationId = parentInvocationId;
      const matches = ports.runs().filter(run => run.parentSessionId === sessionId && run.parentInvocationId === parentInvocationId);
      const run = matches.length === 1 ? matches[0] : undefined;
      if (run && identifier(run.childId)) {
        actor.childId = run.childId;
        const name = sessionDisplayLabel(run.displayName) ?? sessionDisplayLabel(run.agentType);
        if (name) actor.agentName = name;
      }
    }
    return { binding, tool: toolName, actor };
  }

  function refresh() {
    if (disposed) return;
    const titles = new Map<Binding, string | undefined>();
    const project = (source: Source) => {
      const { binding, actor } = source;
      if (!titles.has(binding)) {
        let title: string | undefined;
        try {
          const row = session(binding);
          if (row) title = sessionDisplayLabel(row.title) ?? row.id;
        } catch { /* 单条来源无法核实不影响其他会话。 */ }
        titles.set(binding, title);
      }
      const title = titles.get(binding);
      return title ? { ...actor, title } : undefined;
    };
    const records: WriteRecord[] = [];
    for (const entry of [...active.values(), ...blocked]) {
      const actor = project(entry.source);
      if (!actor) continue;
      const owner = entry.owner && project(entry.owner);
      records.push({ kind: entry.kind, relative: entry.relative, actor, ...(owner && { owner }) });
    }
    if (isDeepStrictEqual(records, published.records)) return;
    published = { revision: published.revision + 1, records };
    try { ports.changed(structuredClone(published)); } catch { /* 窗口重建后可获取新快照。 */ }
  }

  function bind({ sessionId, routeId, taskId }: Route, root: string) {
    // 固定在装配时的会话创建身份，迟到事件不能借用同号的新会话。
    let born: number | undefined;
    try { born = ports.session(sessionId)?.createdAt; } catch { /* 保留工具执行。 */ }
    const binding = identifier(sessionId) && identifier(routeId) && (taskId === undefined || identifier(taskId)) &&
      born !== undefined && Number.isSafeInteger(born) && born >= 0 && path.isAbsolute(root)
      ? { route: { sessionId, routeId, taskId }, born, root } : undefined;
    return ({ kind, scope, relative, owner }: FileWriteActivity) => {
      if (disposed || !binding) return;
      if (kind === "released") {
        const writer = active.get(scope)?.source;
        if (writer?.binding === binding) {
          active.delete(scope);
          finished.set(scope, writer);
          refresh();
        }
        return;
      }
      if (kind !== "writing" && kind !== "busy" && kind !== "changed") return;
      const file = writeDisplayPath(relative);
      const previous = finished.get(scope);
      if (!file || recorded.has(scope) || active.has(scope) ||
          (previous && (kind !== "changed" || previous.binding !== binding))) return;
      let source: Source | undefined;
      try { source = previous ?? sourceFor(binding, scope); } catch { return; }
      if (!source) return;
      const entry: Entry = { source, kind, relative: file };
      if (kind === "writing") {
        active.set(scope, entry);
      } else {
        recorded.add(scope);
        const writer = kind === "busy" && owner && active.get(owner)?.source;
        if (writer && (!writer.actor.parentInvocationId || writer.actor.childId)) entry.owner = writer;
        blocked.push(entry);
        if (blocked.length > RECEIPT_LIMIT) blocked.shift();
      }
      refresh();
    };
  }

  function locate(sessionId: string, invocationId: string): WriteActor | null {
    if (disposed || !identifier(sessionId) || !identifier(invocationId)) return null;
    const matches = new Set<Source>();
    for (const row of [...active.values(), ...blocked]) {
      for (const source of [row.source, row.owner]) {
        if (source?.actor.sessionId === sessionId && source.actor.invocationId === invocationId) matches.add(source);
      }
    }
    const [source] = matches;
    if (!source || matches.size !== 1) return null;
    try {
      const chat = session(source.binding);
      if (chat && reachable(source, chat, ports)) return { ...source.actor, title: sessionDisplayLabel(chat.title) ?? sessionId };
    } catch { /* 历史、身份或当前路由已不可用。 */ }
    return null;
  }

  function forget(id: string) {
    for (const [scope, entry] of active) if (entry.source.actor.sessionId === id) active.delete(scope);
    for (let i = blocked.length - 1; i >= 0; i--) {
      const entry = blocked[i]!;
      if (entry.source.actor.sessionId === id) blocked.splice(i, 1);
      else if (entry.owner?.actor.sessionId === id) delete entry.owner;
    }
    refresh();
  }

  function dispose() {
    disposed = true;
    active.clear();
    blocked.length = 0;
    published = { revision: published.revision + 1, records: [] };
    // 只有持有租约的工具在实际写完的 finally 中才能释放，不因请求取消而抢先清空。
  }
  return { writeLeases, bind, refresh, locate, forget, dispose, snapshot() { refresh(); return structuredClone(published); } };
}
export type FileWriteHost = ReturnType<typeof createFileWriteHost>;

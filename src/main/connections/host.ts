import { createHash, randomUUID } from "node:crypto";
import { win32 } from "node:path";
import type { ConnectionBinding, ConnectionControl, ConnectionScope, ConnectionTransport } from "@innocenceharness/plugin-mcp/connections";
import type { Session } from "../../shared/ipc";
import type {
  ConnectionRetry, ConnectionSession, ConnectionSessionRef, ConnectionTarget, ConnectionsSnapshot,
} from "../../shared/extensionConnectionsIpc";
import type { PendingRequestItem } from "../../shared/pendingRequestsIpc";
import { sessionDisplayLabel } from "../sessionDisplayLabel";
import { connectionRow, newConnection, updateConnection } from "./display";
import type {
  ConnectionFactory, ConnectionInteraction, ConnectionOwner, ConnectionRecord, ConnectionSetup, Pool,
} from "./contract";

interface Ports {
  session(id: string): Pick<Session, "id" | "title" | "workspaceRoot" | "createdAt"> | undefined;
  pending(): readonly PendingRequestItem[];
  interaction: ConnectionInteraction;
  changed(revision: number): void;
}

const stamp = (fields: unknown[]) => createHash("sha256").update(JSON.stringify(fields)).digest("hex");

/** 连接由分发插件创建。主机持有池的生命周期、授权归属及对窗口公开的当前状态。 */
export function createConnectionHost(ports: Ports) {
  const pools = new Map<() => Pool, Pool>();
  const records = new Map<string, ConnectionRecord>();
  const slots = new Map<string, string>();
  const draining = new Set<Promise<void>>();
  let revision = 0;
  let disposed = false;
  let observed = false;

  function changed() {
    if (disposed) return;
    revision++;
    try { ports.changed(revision); } catch { /* 重新打开窗口可按版本读取。 */ }
  }

  function session(id: string) {
    const s = ports.session(id);
    if (s?.id === id && Number.isSafeInteger(s.createdAt) && s.createdAt >= 0) return s;
  }

  function summary(ref: ConnectionSessionRef): ConnectionSession | undefined {
    const s = session(ref.sessionId);
    if (!s || s.createdAt !== ref.createdAt) return;
    const project = s.workspaceRoot && win32.isAbsolute(s.workspaceRoot) && sessionDisplayLabel(win32.basename(s.workspaceRoot));
    return { sessionId: s.id, createdAt: s.createdAt, title: sessionDisplayLabel(s.title) ?? s.id, ...(project && { project }) };
  }

  function close(record: ConnectionRecord, stale = false) {
    const live = record.live;
    if (!live) return;
    delete record.live;
    live.controller.abort();
    const row = record.row;
    const reason = stale || row.reason === "stale" ? "stale" : "retired";
    if (reason === "stale") live.invalidate?.();
    if (row.reason !== reason || row.state !== "idle" || row.users) {
      updateConnection(row, { state: "idle", reason, users: 0, attempts: row.attempts, canRetry: false });
    }
    if (stale) {
      const done = (async () => live.control.invalidate())().catch(() => {});
      draining.add(done);
      void done.finally(() => draining.delete(done));
    }
    // 只保留有限的已结束摘要，绝不为腾位置丢弃仍有使用者的控制句柄。
    if (records.size > 512) for (const older of records.values()) {
      if (!older.live) remove(older);
      if (records.size <= 512) break;
    }
    changed();
  }

  function remove(record: ConnectionRecord) {
    if (!records.delete(record.row.connectionId)) return;
    if (slots.get(record.slot) === record.row.connectionId) slots.delete(record.slot);
    close(record, true);
  }

  function getPool<T extends Pool>(create: () => T): T {
    if (disposed) throw new Error("Connection host unavailable");
    const held = pools.get(create);
    if (held) return held as T;
    const instance = create();
    pools.set(create, instance);
    return instance;
  }

  function factory(owner: ConnectionOwner): ConnectionFactory {
    const { sessionId, routeId, workspaceRoot } = owner;
    const createdAt = session(sessionId)?.createdAt;
    const eligible = () => !disposed && createdAt !== undefined && session(sessionId)?.createdAt === createdAt;
    return (setup: ConnectionSetup): ConnectionScope => ({
      member: stamp([sessionId, createdAt]),
      workspaceRoot, buildSignal: owner.build?.signal, getPool,
      ownsInvocation(scope) {
        return eligible() && owner.current?.() !== false && scope.sessionId === sessionId &&
          scope.routeId === routeId && scope.taskId === owner.taskId;
      },
      bind(name: string, transport: ConnectionTransport, control: ConnectionControl): ConnectionBinding {
        if (!eligible() || createdAt === undefined) throw new Error("Session unavailable");
        const definition = setup.describe(name);
        const slot = stamp([sessionId, createdAt, routeId, setup.key, name]);
        const partition = stamp([workspaceRoot, owner.taskId, owner.permission, definition.source,
          definition.plugin, setup.key, definition.identity, name]);
        const previous = records.get(slots.get(slot) ?? "");
        if (previous) remove(previous);
        const connectionId = randomUUID();
        const row = newConnection(connectionId, definition.displayName ?? name, routeId, transport, definition, slot);
        const record: ConnectionRecord = { sessionId, createdAt, slot, row };
        const controller = new AbortController();
        const active = () => !controller.signal.aborted && eligible() && records.get(connectionId) === record
          && owner.current?.() !== false;
        const current = async () => {
          try {
            if (active() && await definition.current?.() !== false && active()) return true;
          } catch { /* 无法证明当前身份，立即停用。 */ }
          if (record.live?.controller === controller) close(record, true);
          return false;
        };
        record.live = { control, current, controller, root: workspaceRoot, retrying: false, invalidate: owner.invalidate };
        slots.set(slot, connectionId);
        records.set(connectionId, record);
        changed();
        const source = {
          ...owner, service: row.name, partition, connectionId, current: active, verify: current,
          source: { source: row.source, group: row.group, plugin: row.plugin, routeId: row.routeId },
        };
        return {
          partition, current,
          publish(update) {
            if (!record.live || !eligible() || records.get(connectionId) !== record) return;
            updateConnection(row, update);
            changed();
          },
          async authorize(server, signal) {
            const joined = AbortSignal.any([signal, controller.signal]);
            if (server.name !== name || !await current() || joined.aborted) return { status: "declined", reason: "Unavailable" };
            const result = await ports.interaction.authorize(source, server, joined);
            return await current() && !joined.aborted ? result : { status: "declined", reason: "Unavailable" };
          },
          async elicit(form, scope, signal) {
            const joined = AbortSignal.any([signal, controller.signal]);
            if (!scope.toolName.startsWith("mcp__" + name + "__") || !await current() || joined.aborted) return { action: "cancel" };
            const response = await ports.interaction.elicit(source, form, scope, joined);
            return await current() && !joined.aborted ? response : { action: "cancel" };
          },
          close() { close(record); },
        };
      },
    });
  }

  function prune() {
    for (const record of records.values()) {
      if (session(record.sessionId)?.createdAt !== record.createdAt) remove(record);
    }
  }

  function list(target: ConnectionSessionRef | string | null, current?: ConnectionSessionRef): ConnectionsSnapshot {
    if (disposed) throw new Error("Connections unavailable");
    observed = true;
    prune();
    const selected = typeof target === "string" ? summary({ sessionId: target, createdAt: session(target)?.createdAt ?? -1 })
      : target && summary(target);
    const active = current && summary(current);
    const sessions = new Map<string, ConnectionSession>();
    if (active) sessions.set(active.sessionId, active);
    if (selected) sessions.set(selected.sessionId, selected);
    const pending = ports.pending();
    const rows = [];
    for (const record of records.values()) {
      if (!sessions.has(record.sessionId)) {
        const s = summary(record);
        if (s) sessions.set(record.sessionId, s);
      }
      if (selected?.sessionId === record.sessionId && selected.createdAt === record.createdAt)
        rows.push(connectionRow(record, pending));
    }
    return { sessions: [...sessions.values()], selected: selected ?? null, expired: target !== null && !selected, rows, revision };
  }

  function lookup(target: ConnectionTarget) {
    const record = records.get(target.connectionId);
    if (disposed || !record || record.sessionId !== target.sessionId || record.createdAt !== target.createdAt ||
        !summary(record)) return;
    return record;
  }

  async function retry(target: ConnectionRetry, stillOwner: () => boolean = () => true) {
    const record = lookup(target);
    const live = record?.live;
    const valid = () => !!record?.row.canRetry && record.row.version === target.version && record.live === live;
    if (!live || live.retrying || !valid()) return { ok: false };
    live.retrying = true;
    try {
      if (!await live.current() || !valid() || !stillOwner()) return { ok: false };
      return { ok: await live.control.retry(() => valid() && stillOwner()) };
    } catch { return { ok: false }; }
    finally { live.retrying = false; }
  }

  async function revalidate() {
    await Promise.all([...records.values()].map(record => record.live?.current()));
  }

  return {
    factory, list, retry, revalidate,
    workspace(target: ConnectionTarget) {
      const record = lookup(target);
      const root = record?.live?.root;
      return root && record.row.source === "project" && session(target.sessionId)?.workspaceRoot === root ? root : null;
    },
    refresh() { prune(); if (observed) changed(); },
    requestsChanged() { if (observed) changed(); },
    async dispose() {
      disposed = true;
      for (const record of records.values()) remove(record);
      await Promise.allSettled([...draining, ...[...pools.values()].map(async pool => pool.dispose())]);
      pools.clear();
    },
  };
}

export type ConnectionHost = ReturnType<typeof createConnectionHost>;

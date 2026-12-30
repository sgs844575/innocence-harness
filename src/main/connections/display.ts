import type { ConnectionTransport, ConnectionUpdate } from "@innocenceharness/plugin-mcp/connections";
import type { ConnectionRow, ServiceOrigin } from "../../shared/extensionConnectionsIpc";
import type { PendingRequestItem } from "../../shared/pendingRequestsIpc";
import { sessionDisplayLabel } from "../sessionDisplayLabel";
import type { ConnectionRecord, Definition } from "./contract";

const states = new Set(["off", "idle", "working", "on", "auth", "backoff", "failure"]);
const reasons = new Set([
  "firstTry", "checking", "ready", "empty", "disabled", "restricted", "invalid", "stale",
  "authorizing", "unauthorized", "disconnected", "timeout", "protocol", "unavailable",
  "manual", "automatic", "exhausted", "retired", "unsafe", "unsupported", "ambiguous", "conflict", "capacity",
]);
const count = (v: number | undefined) => Number.isSafeInteger(v) && v! >= 0;

export function publicName(name: string) {
  if (typeof name !== "string") return;
  const text = name.trim();
  if (/^#[a-f0-9]{8}$/.test(text) || /^basic$/i.test(text)) return text;
  if (/密碼|密鑰|私鑰|秘鑰|驗證碼|安全碼|授權碼|憑證|憑據|pin(?:number|digit|value|field)/iu.test(text.normalize("NFKC").replace(/[._ -]/g, ""))) return;
  if (!text || text.length > 128 || !/^[\p{L}\p{N}_. -]+$/u.test(text) || text.includes("..") ||
      (!sessionDisplayLabel(text) && !(/^[a-z]+(?:-[a-z]+)+$/.test(text) && sessionDisplayLabel(text.replaceAll("-", " "))))) return;
  return text;
}

export function publicOrigin(value?: ServiceOrigin): ServiceOrigin | undefined {
  if (!value || !["user", "project", "group", "plugin", "unknown"].includes(value.source)) return;
  const plugin = value.source === "plugin" && value.plugin && publicName(value.plugin);
  const group = value.source === "group" && value.group && publicName(value.group);
  const routeId = value.routeId && publicName(value.routeId);
  return { source: value.source, ...(plugin && { plugin }), ...(group && { group }), ...(routeId && { routeId }) };
}

export function newConnection(
  connectionId: string, name: string, route: string, transport: ConnectionTransport, definition: Definition, slot: string,
): ConnectionRow {
  const tag = slot.slice(0, 8);
  const plugin = definition.source === "plugin" && (publicName(definition.plugin ?? "") ?? "#" + tag);
  const owner = publicName(definition.group ?? "");
  const group = definition.source === "group" && ((owner && publicName(owner + " " + tag)) || "#" + tag);
  const routeId = publicName(route);
  return {
    connectionId, version: 0, name: publicName(name) ?? "#" + tag, transport, source: definition.source,
    ...(plugin && { plugin }), ...(group && { group }), ...(routeId && { routeId }), state: "idle", reason: "firstTry",
    attempts: 0, users: 0, canRetry: false, changedAt: Date.now(), recent: [], requests: [],
  };
}

/** 连接层只提供受限状态码。不能把原始客户端、异常对象或连接参数透传到窗口。 */
export function updateConnection(row: ConnectionRow, update: ConnectionUpdate): void {
  const { state, reason, tools, users, attempts, nextRetryAt } = update;
  if (!states.has(state) || !reasons.has(reason)) return;
  row.version++;
  row.state = state;
  row.reason = reason;
  row.attempts = count(attempts) ? attempts : 0;
  row.users = count(users) ? users : 0;
  row.canRetry = update.canRetry === true && row.users > 0 && (state === "failure" || state === "backoff")
    && !["unauthorized", "invalid", "stale", "retired", "restricted", "disabled", "protocol"].includes(reason);
  if (state === "on" && count(tools)) row.tools = tools;
  else delete row.tools;
  if (state === "backoff" && count(nextRetryAt)) row.nextRetryAt = nextRetryAt;
  else delete row.nextRetryAt;
  row.changedAt = Date.now();
  row.recent.unshift({ at: row.changedAt, reason });
  if (row.recent.length > 5) row.recent.length = 5;
}

export function connectionRow(record: ConnectionRecord, pending: readonly PendingRequestItem[]) {
  const row = structuredClone(record.row);
  if (record.live) {
    for (const { sessionId, connectionId, requestId, kind, serial } of pending) {
      if (sessionId === record.sessionId && connectionId === row.connectionId && kind !== "permission")
        row.requests.push({ sessionId, requestId, kind, serial });
    }
  }
  return row;
}

import type { ConnectionRow, ConnectionSession } from "../../../../../shared/extensionConnectionsIpc";

export type Label = (key: string) => string;
type ReasonMap = Record<ConnectionRow["reason"], string>;

export const transport = { stdio: "stdio", http: "HTTP", sse: "SSE", ws: "WebSocket" };

export function sessionName(session: ConnectionSession, sessions: ConnectionSession[], label: Label) {
  const { sessionId, project, title } = session;
  let n = 4;
  while (n < sessionId.length && sessions.some(other => other.sessionId !== sessionId &&
    other.sessionId.slice(-n) === sessionId.slice(-n))) n++;
  return [project || label("unknownProject"), sessionId.slice(-n), title].join(" · ");
}

export { sourceName } from "../../../lib/connectionSource";

export function toolCount(row: ConnectionRow, label: Label) {
  const { tools } = row;
  if (row.state !== "on" || tools === undefined || !Number.isSafeInteger(tools) || tools < 0) return "—";
  if (!tools && (row.reason === "conflict" || row.reason === "capacity")) return label("unregistered");
  return label(tools === 0 ? "noTools" : tools === 1 ? "oneTool" : "tools").replace("{n}", String(tools));
}
export function usage(users: number, label: Label) {
  return label(users > 1 ? "sharing" : users === 1 ? "solo" : "noClients").replace("{n}", String(users));
}
export function statusText(row: ConnectionRow, label: Label) {
  return label(row.state === "working" && row.reason === "checking" ? "checking" : row.state);
}

export const activity: ReasonMap = {
  firstTry: "firstTry", checking: "checking", ready: "verified", empty: "checkedEmpty",
  disabled: "off", restricted: "restriction", invalid: "invalid", stale: "stale",
  authorizing: "auth", unauthorized: "authFail", disconnected: "lostShort", timeout: "timeout",
  protocol: "protocol", unavailable: "unavailable", manual: "retried", automatic: "autoRun",
  exhausted: "exhausted", retired: "retired", unsafe: "sensitiveMsg", unsupported: "unsupportedMsg",
  ambiguous: "unknownMsg", conflict: "conflict", capacity: "capacity",
};

const explanations: ReasonMap = {
  ...activity, firstTry: "waiting", checking: "checkingHint", ready: "ready", empty: "healthyZero",
  disabled: "disabledMsg", restricted: "restricted", invalid: "invalidMsg", stale: "staleMsg",
  authorizing: "authMsg", unauthorized: "authError", disconnected: "disconnectedMsg", timeout: "timeoutMsg",
  protocol: "protocolMsg", unavailable: "unavailableMsg", manual: "waiting", automatic: "waiting",
  exhausted: "limitMsg", retired: "noUser",
};

export function explanation(row: ConnectionRow, label: Label) {
  let key = explanations[row.reason];
  if (row.reason === "checking" && !row.attempts) key = "firstCheck";
  if (row.reason === "disabled" && row.source === "project") key = "offMsg";
  if (row.reason === "authorizing" && !row.requests.length) key = "authWait";
  if (row.reason === "ready" && row.tools === 0) key = "healthyZero";
  if (row.reason === "exhausted" && !row.canRetry) key = "exhausted";
  const more = row.state === "backoff" ? " " + label("reasonSchedule") : "";
  return label(key) + more;
}

export function clock(locale: string) {
  const short = new Intl.DateTimeFormat(locale === "zh-CN" ? "zh-CN" : "en-US", {
    hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23",
  });
  return (stamp: number) => {
    const date = new Date(stamp);
    return Number.isFinite(stamp) && Number.isFinite(date.getTime()) ? short.format(date) : "—";
  };
}

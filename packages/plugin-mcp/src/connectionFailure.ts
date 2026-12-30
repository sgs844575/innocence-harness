import type { ConnectionFailureKind } from "./connections";

const reasons = {
  invalid: "Invalid extension configuration.",
  unauthorized: "Extension authorization required.",
  unavailable: "Extension unavailable.",
  disconnected: "MCP 服务器不可用",
  timeout: "Extension request timed out.",
  protocol: "Extension request failed.",
} satisfies Record<ConnectionFailureKind, string>;

/** 外部进程、协议和网络错误均不可携带原始文本、调用参数、地址或异常堆栈。 */
export class ConnectionFailure extends Error {
  constructor(readonly kind: ConnectionFailureKind, message = reasons[kind]) {
    super(message);
    this.name = "ConnectionFailure";
    this.stack = undefined;
  }
}

export function cancelled() {
  const error = new ConnectionFailure("disconnected", "MCP 请求已中止");
  error.name = "AbortError";
  return error;
}

export function failureKind(error: unknown): ConnectionFailureKind {
  if (error instanceof ConnectionFailure) return error.kind;
  if (!(error instanceof Error)) return "unavailable";
  const data = error as Error & { status?: number; statusCode?: number; code?: string | number };
  const code = data.status ?? data.statusCode ?? data.code;
  if (code === 401 || code === 403 || data.name === "UnauthorizedError") return "unauthorized";
  if (code === 408 || code === 504 || code === -32001 || code === "ETIMEDOUT" || data.name === "TimeoutError") return "timeout";
  if (code === -32000 || code === "ECONNRESET" || code === "EPIPE") return "disconnected";
  if (typeof code === "number" && code < 0 || "issues" in data || data instanceof SyntaxError) return "protocol";
  if (typeof code === "number" && code >= 400 && code < 500 && code !== 429) return "invalid";
  if (typeof code === "string" && /^(?:ENOENT|EACCES|EPERM|ENOTDIR|EINVAL|ERR_INVALID_.+)$/.test(code)) return "invalid";
  return "unavailable";
}

export function observe(effect: () => unknown) {
  try { void Promise.resolve(effect()).catch(() => {}); } catch { /* 观察端失败不影响传输的收尾。 */ }
}

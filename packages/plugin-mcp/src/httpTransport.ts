import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { SSEClientTransport } from "@modelcontextprotocol/sdk/client/sse.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import type { JSONRPCMessage } from "@modelcontextprotocol/sdk/types.js";
import { ConnectionFailure, failureKind } from "./connectionFailure";
import type { TransportEvents } from "./connections";
import type { HttpServerOptions } from "./jsonrpc-http";
import { ReverseRequests } from "./reverseRequests";

/** 只拦截服务发起的请求。协商、流拆帧、请求编号和超时继续交给底层协议客户端。 */
export class HttpTransport implements Transport {
  onmessage?: Transport["onmessage"];
  onclose?: Transport["onclose"];
  private readonly wire: StreamableHTTPClientTransport | SSEClientTransport;
  private readonly reverse: ReverseRequests;
  private readonly url: URL;
  private endpoint?: string;
  private session?: string;
  private ended = false;

  constructor(options: HttpServerOptions, events: TransportEvents | undefined, private readonly lost: (error: unknown) => void) {
    try {
      const url = this.url = new URL(options.url);
      if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.hash)
        throw new ConnectionFailure("invalid");
      const init = { requestInit: { headers: new Headers(options.headers) }, fetch: this.fetch.bind(this) };
      this.wire = options.type === "sse"
        ? new SSEClientTransport(url, init)
        : new StreamableHTTPClientTransport(url, {
          ...init,
          // 重连预算与新的配置代次只由连接池管理。
          reconnectionOptions: { initialReconnectionDelay: 1000, maxReconnectionDelay: 1000, reconnectionDelayGrowFactor: 1, maxRetries: 0 },
        });
    } catch { throw new ConnectionFailure("invalid"); }
    this.reverse = new ReverseRequests(events, reply => {
      if (!this.ended) void this.wire.send(reply).catch(lost);
    });
    this.wire.onmessage = message => {
      const response = this.reverse.receive(message);
      if (response) this.onmessage?.(response);
    };
    this.wire.onerror = lost;
    this.wire.onclose = () => this.onclose?.();
  }

  start() { return this.wire.start(); }
  setProtocolVersion(version: string) { this.wire.setProtocolVersion(version); }

  async send(message: JSONRPCMessage) {
    if (this.ended) throw new ConnectionFailure("disconnected");
    this.reverse.sent(message);
    if ("method" in message && message.method === "notifications/cancelled") {
      message = { ...message, params: { requestId: message.params?.requestId, reason: "Request cancelled." } };
    }
    await this.wire.send(message);
  }

  end() {
    this.ended = true;
    this.reverse.close();
  }

  async terminateSession() {
    if (!(this.wire instanceof StreamableHTTPClientTransport) || !this.wire.sessionId) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        this.wire.terminateSession(),
        new Promise<void>(resolve => { timer = setTimeout(resolve, 1500); }),
      ]);
    } catch { /* 对端未完成注销时仍须关闭本机流。 */ }
    finally { clearTimeout(timer); }
  }

  close() {
    this.end();
    return this.wire.close();
  }

  private async fetch(input: string | URL, init?: RequestInit) {
    try {
      const target = new URL(input);
      const method = init?.method ?? "GET";
      if (this.ended && method !== "DELETE") throw new ConnectionFailure("disconnected");
      if (target.origin !== this.url.origin || target.username || target.password || target.hash)
        throw new ConnectionFailure("invalid");
      // 锁定已协商的提交端点和会话，避免后续指示把凭据或选择转交到另一端。
      if (method === "POST" && (this.endpoint ??= target.href) !== target.href) throw new ConnectionFailure("protocol");
      const response = await fetch(target, { ...init, redirect: "manual" });
      const id = response.headers.get("mcp-session-id");
      if (id !== null && (this.session ??= id) !== id) {
        void response.body?.cancel().catch(() => {});
        throw new ConnectionFailure("protocol");
      }
      if (!response.ok && !(response.status === 405 && method !== "POST")) {
        void response.body?.cancel().catch(() => {});
        const status = response.status;
        throw new ConnectionFailure(status < 400 ? "invalid" : failureKind(Object.assign(new Error(), { status })));
      }
      return response;
    } catch (error) {
      const safe = new ConnectionFailure(failureKind(error));
      this.lost(safe);
      throw safe;
    }
  }
}

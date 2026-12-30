import { WebSocket } from "ws";
import type { TransportEvents } from "./connections";
import { ConnectionFailure, failureKind } from "./connectionFailure";
import { FramedClient } from "./framedClient";

export interface WsServerOptions {
  timeout?: number;
  protocolVersion?: string;
  url: string;
  headers?: Record<string, string>;
  connectTimeoutMs?: number;
}

export interface WsRequestOptions { signal?: AbortSignal }

export class WsJsonRpcClient extends FramedClient {
  private socket?: WebSocket;

  constructor(private readonly options: WsServerOptions, events?: TransportEvents) {
    super(events, options.timeout, options.connectTimeoutMs);
  }

  protected connect(ready: () => void): void {
    const url = new URL(this.options.url);
    if (!["ws:", "wss:"].includes(url.protocol) || url.username || url.password || url.hash)
      throw new ConnectionFailure("invalid");
    let opened = false;
    const socket = this.socket = new WebSocket(url.href, {
      headers: this.options.headers, handshakeTimeout: this.options.connectTimeoutMs ?? 15_000,
    });
    socket.on("open", () => { opened = true; ready(); });
    socket.on("message", (data, binary) => {
      if (binary || Array.isArray(data)) return;
      this.receive(typeof data === "string" ? data : Buffer.from(data as ArrayBuffer).toString("utf8"));
    });
    socket.on("error", error => {
      // 握手库未单独公开 HTTP 状态，只有固定诊断中的数字可用于分类。
      const code = /^Unexpected server response: (\d{3})$/.exec(error.message)?.[1];
      const kind = code ? failureKind(Object.assign(new Error(), { status: Number(code) })) : failureKind(error);
      this.disconnect(opened ? "disconnected" : kind);
    });
    socket.on("close", code => this.disconnect(code === 1008 || code === 4401 || code === 4403 ? "unauthorized" : "disconnected"));
  }

  protected write(text: string) {
    if (this.socket?.readyState !== WebSocket.OPEN) throw new ConnectionFailure("disconnected");
    this.socket.send(text);
  }

  protected async release() {
    const socket = this.socket;
    if (!socket || socket.readyState === WebSocket.CLOSED) return;
    await new Promise<void>(resolve => {
      const timer = setTimeout(() => { this.terminate(); resolve(); }, 2_000);
      socket.once("close", () => { clearTimeout(timer); resolve(); });
      try { socket.close(1000); } catch { clearTimeout(timer); this.terminate(); resolve(); }
    });
  }

  protected terminate() {
    try { this.socket?.terminate(); } catch { /* 已关闭。 */ }
  }
}

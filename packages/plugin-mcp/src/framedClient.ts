import { addAbortListener } from "node:events";
import { JSONRPCMessageSchema, type JSONRPCMessage } from "@modelcontextprotocol/sdk/types.js";
import type { ConnectionFailureKind, ExtensionClient, TransportEvents } from "./connections";
import { cancelled, ConnectionFailure, failureKind, observe } from "./connectionFailure";
import { ReverseRequests } from "./reverseRequests";

const REQUEST_TIMEOUT = 60_000;
interface Pending {
  resolve(value: unknown): void;
  reject(error: Error): void;
  detach(): void;
}

/** 逐行进程和逐帧套接字共用本机请求表。一个实例只对应一次物理连接。 */
export abstract class FramedClient implements ExtensionClient {
  private nextId = 0;
  private readonly pending = new Map<number, Pending>();
  private readonly reverse: ReverseRequests;
  private opened = false;
  private opening?: Pending;
  private ended?: ConnectionFailure;
  private disposal?: Promise<void>;
  onExit?: () => void;

  constructor(private readonly events?: TransportEvents, private readonly timeout = REQUEST_TIMEOUT,
    private readonly connectTimeout = 15_000) {
    this.reverse = new ReverseRequests(events, message => this.send(message));
  }

  protected abstract connect(ready: () => void): void;
  protected abstract write(text: string): void;
  protected abstract release(): Promise<void>;
  protected abstract terminate(): void;

  get isExited(): boolean { return !!this.ended; }

  start(): Promise<void> {
    if (this.opening || this.opened || this.ended) return Promise.reject(new ConnectionFailure("invalid"));
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.disconnect("timeout");
        this.terminate();
      }, this.connectTimeout);
      this.opening = { resolve: () => resolve(), reject, detach: () => clearTimeout(timer) };
      try {
        this.connect(() => {
          if (!this.opening || this.ended) return;
          this.opened = true;
          this.opening.detach();
          this.opening.resolve(undefined);
          this.opening = undefined;
        });
      } catch (error) {
        this.disconnect(error instanceof TypeError ? "invalid" : failureKind(error));
      }
    });
  }

  request<T>(method: string, params?: unknown, options?: { signal?: AbortSignal }): Promise<T> {
    if (this.ended || !this.opened) return Promise.reject(this.ended ?? new ConnectionFailure("unavailable"));
    if (options?.signal?.aborted) return Promise.reject(cancelled());
    const id = ++this.nextId;
    return new Promise<T>((resolve, reject) => {
      const interrupt = (reason: Error) => {
        if (!this.take(id)) return;
        this.notify("notifications/cancelled", { requestId: id, reason: "Request cancelled." });
        reject(reason);
      };
      const timer = setTimeout(() => interrupt(new ConnectionFailure("timeout")), this.timeout);
      const abort = options?.signal && addAbortListener(options.signal, () => interrupt(cancelled()));
      this.pending.set(id, {
        resolve: value => resolve(value as T), reject,
        detach: () => { clearTimeout(timer); abort?.[Symbol.dispose](); },
      });
      this.send({ jsonrpc: "2.0", id, method, params } as JSONRPCMessage);
    });
  }

  notify(method: string, params?: unknown): void {
    this.send({ jsonrpc: "2.0", method, params } as JSONRPCMessage);
  }

  protected receive(text: string) {
    if (this.ended) return;
    let raw: unknown;
    try { raw = JSON.parse(text); } catch { return; } // 容忍服务器混入的普通日志。
    const frame = JSONRPCMessageSchema.safeParse(raw);
    if (!frame.success) {
      // 畸形反向请求也绝不能占用本机的同号应答槽。
      if (raw && typeof raw === "object" && !("method" in raw) && "id" in raw && typeof raw.id === "number") {
        this.reverse.interrupt(raw.id);
        this.take(raw.id)?.reject(new ConnectionFailure("protocol"));
      }
      return;
    }
    const response = this.reverse.receive(frame.data);
    if (!response || "method" in response || typeof response.id !== "number") return;
    const pending = this.take(response.id);
    if ("error" in response) pending?.reject(new ConnectionFailure("protocol"));
    else pending?.resolve(response.result);
  }

  protected disconnect(kind: ConnectionFailureKind = "disconnected") {
    if (this.ended) return;
    this.end(new ConnectionFailure(kind));
    observe(() => this.onExit?.());
    observe(() => this.events?.closed(kind));
  }

  dispose(): Promise<void> {
    this.end(new ConnectionFailure("disconnected", "MCP 客户端已释放"));
    return this.disposal ??= this.release().catch(() => {});
  }

  stop(): void {
    this.end(new ConnectionFailure("disconnected", "MCP 客户端已停止"));
    this.terminate();
  }

  private end(error: ConnectionFailure) {
    if (this.ended) return;
    this.ended = error;
    this.reverse.close();
    this.opening?.detach();
    this.opening?.reject(error);
    this.opening = undefined;
    for (const id of this.pending.keys()) this.take(id)?.reject(error);
  }

  private take(id: number) {
    const entry = this.pending.get(id);
    this.pending.delete(id);
    entry?.detach();
    return entry;
  }

  private send(message: JSONRPCMessage): void {
    if (!this.opened || this.ended) return;
    try {
      const text = JSON.stringify(message);
      this.reverse.sent(message);
      this.write(text);
    } catch { this.disconnect(); }
  }
}

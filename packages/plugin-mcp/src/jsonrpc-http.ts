import { addAbortListener } from "node:events";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import type { ConnectionFailureKind, TransportEvents } from "./connections";
import { cancelled, ConnectionFailure, failureKind, observe } from "./connectionFailure";
import { listTools } from "./connection-protocol";
import { HttpTransport } from "./httpTransport";

export interface HttpServerOptions { url: string; type?: "http" | "sse"; headers?: Record<string, string>; timeout?: number; protocolVersion?: string }

export class HttpJsonRpcClient {
  private readonly client: Client;
  private readonly transport: HttpTransport;
  private opened = false;
  private ready = false;
  private failure?: ConnectionFailure;
  private disposal?: Promise<void>;
  private rejectStart?: (error: ConnectionFailure) => void;

  constructor(private readonly options: HttpServerOptions, private readonly events?: TransportEvents) {
    this.client = new Client({ name: "InnocenceHarness", version: "0.1.0" }, {
      capabilities: events?.elicit ? { elicitation: { form: {} } } : {},
    });
    this.transport = new HttpTransport(options, events, error => {
      const reason = failureKind(error);
      this.end(this.ready && reason === "unavailable" ? "disconnected" : reason);
    });
    this.client.onclose = () => { if (this.ready) this.end("disconnected"); };
  }

  get isExited() { return !!this.failure; }

  async start() {
    if (this.opened || this.failure) throw this.failure ?? new ConnectionFailure("invalid");
    this.opened = true;
    const timeout = this.options.timeout ?? 60000;
    // 建立事件流和首次端点此时还没有请求编号，协议自身的请求计时器尚未生效。
    const timer = setTimeout(() => this.end("timeout"), timeout);
    try {
      await Promise.race([
        new Promise<never>((_resolve, reject) => { this.rejectStart = reject; }),
        this.client.connect(this.transport, { timeout }),
      ]);
      if (this.failure) throw this.failure;
      this.ready = true;
    } catch (error) {
      // 网络层已先通过传输事件落定具体原因。其余握手校验失败不可按临时故障重试。
      const reason = failureKind(error);
      await this.end(reason === "unavailable" ? "protocol" : reason);
      throw this.failure;
    } finally {
      clearTimeout(timer);
      this.rejectStart = undefined;
    }
  }

  async request<T>(method: string, params?: unknown, options?: { signal?: AbortSignal; timeout?: number }): Promise<T> {
    if (this.failure || !this.ready) throw this.failure ?? new ConnectionFailure("disconnected");
    if (options?.signal?.aborted) throw cancelled();
    if (method === "initialize") return {} as T; // 连接阶段已经协商。
    const abort = new AbortController();
    const listener = options?.signal && addAbortListener(options.signal, () => abort.abort(cancelled()));
    const call = { signal: abort.signal, timeout: options?.timeout ?? this.options.timeout };
    try {
      // 保留原客户端无参取完整列表的约定。连接池逐页传入参数，共用同一套分页校验。
      if (method === "tools/list" && params === undefined) {
        const tools = await listTools({ request: (name, page) => this.request(name, page, call) }, abort.signal);
        return { tools } as T;
      }
      const result = method === "tools/list"
        ? await this.client.listTools(params as { cursor?: string } | undefined, call)
        : method === "tools/call"
          ? await this.client.callTool(params as { name: string; arguments?: Record<string, unknown> }, undefined, call)
          : undefined;
      if (this.failure) throw this.failure;
      if (!result) throw new ConnectionFailure("protocol");
      return result as T;
    } catch (error) {
      if (abort.signal.aborted) throw cancelled();
      throw this.failure ?? new ConnectionFailure(failureKind(error));
    } finally {
      listener?.[Symbol.dispose]();
    }
  }

  notify(_method: string, _params?: unknown) { /* 初始化通知及取消通知均由协议客户端发送。 */ }
  dispose(): Promise<void> { return this.end(); }
  stop() { void this.end(); }

  private end(reason?: ConnectionFailureKind): Promise<void> {
    if (this.disposal) return this.disposal;
    this.failure = reason ? new ConnectionFailure(reason) : new ConnectionFailure("disconnected", "Extension client closed.");
    const terminate = this.ready && !reason;
    this.ready = false;
    this.disposal = Promise.resolve().then(async () => {
      if (terminate) await this.transport.terminateSession();
      await this.client.close().catch(() => {});
    });
    this.transport.end();
    this.rejectStart?.(this.failure);
    if (reason) observe(() => this.events?.closed(reason));
    return this.disposal;
  }
}

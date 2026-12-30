import { randomUUID } from "node:crypto";
import { relative } from "node:path";
import type { ToolContext, ToolsService } from "@innocenceharness/harness-tools";
import { isComputerCapability } from "./computerAccess";
import { isMcpServerEntry } from "./config";
import type { ConnectionBinding, ConnectionReason, ConnectionUpdate, RejectedInput } from "./connections";
import { connectionIdentity, fingerprint, mergeHeaders, transportOf, type McpPluginOptions, type ServerOptions } from "./connection-options";
import { active } from "./connection-protocol";
import { ConnectionTools } from "./connection-tools";
import type { ConnectionPool } from "./connection-pool";
import type { SharedConnection } from "./shared-connection";
import { observe } from "./connectionFailure";

/** 每份订阅单独绑定主机、取得授权，只有有效配置和授权完全一致才加入共享传输。 */
export class ConnectionSubscription {
  readonly tools: ConnectionTools;
  readonly member: string;
  binding?: ConnectionBinding;
  private readonly abort = new AbortController();
  readonly signal = this.abort.signal;
  private connection?: SharedConnection;
  private source?: string;
  private matches?: () => Promise<boolean>;
  private status?: ConnectionUpdate;
  private closing?: Promise<void>;

  constructor(
    private readonly pool: ConnectionPool,
    service: ToolsService,
    private readonly options: McpPluginOptions,
    readonly name: string,
  ) {
    this.member = options.connectionScope?.member || randomUUID();
    this.tools = new ConnectionTools(service, options, name);
  }

  publish(state: ConnectionUpdate): void {
    if (this.signal.aborted) return;
    this.status = state;
    const update = { ...state };
    if (state.state === "on") {
      update.tools = this.tools.count;
      if (state.reason === "ready") {
        if (this.tools.limited) update.reason = "capacity";
        else if (this.tools.conflict) update.reason = "conflict";
        else if (!this.tools.count) update.reason = "empty";
      }
    }
    observe(() => this.binding?.publish(update));
  }

  rejected(reason: RejectedInput): void {
    if (this.status?.state === "on") this.publish({ ...this.status, reason });
  }

  private local(state: ConnectionUpdate["state"], reason: ConnectionReason): void {
    this.publish({ state, reason, users: state === "off" ? 0 : 1, attempts: 0, canRetry: false });
  }

  get failure(): ConnectionReason | undefined {
    if (this.signal.aborted) return;
    return this.status?.state === "failure" || this.status?.state === "backoff" ? this.status.reason : undefined;
  }

  allows(ctx: ToolContext, expected: string, method: string): boolean {
    try {
      const scope = this.options.connectionScope;
      if (scope && (!ctx.scope?.invocationId?.trim() || !ctx.scope.sessionId?.trim() ||
          !ctx.scope.routeId?.trim() || ctx.scope.toolName !== expected ||
          relative(scope.workspaceRoot, ctx.workspaceRoot) || scope.ownsInvocation(ctx.scope) !== true)) return false;
      const computer = isComputerCapability(this.name, this.options.servers[this.name]) || isComputerCapability(method);
      return !computer || this.options.isComputerEnabled?.() !== false;
    } catch {
      return false;
    }
  }

  async current(): Promise<boolean> {
    if (this.signal.aborted) return false;
    try {
      const binding = this.binding;
      const host = !binding || await active(this.signal, () => binding.current());
      const valid = host === true && (!this.matches || await active(this.signal, this.matches));
      const config = this.options.servers[this.name];
      if (valid && config && fingerprint(config) === this.source && !this.signal.aborted) return true;
    } catch { /* 不明确的归属不能续用。 */ }
    void this.close("stale");
    return false;
  }

  private async authorize(config: ServerOptions): Promise<ServerOptions | undefined> {
    if (!("url" in config)) return config;
    const bound = this.binding?.authorize?.bind(this.binding);
    const legacy = this.binding ? undefined : this.options.authorizeServer;
    if (!bound && !legacy) return config.oauth ? undefined : config;
    this.local("auth", "authorizing");
    const server = { name: this.name, url: config.url, ...(config.oauth ? { oauth: config.oauth } : {}) };
    try {
      const reply = await active(this.signal, () => bound ? bound(server, this.signal) : legacy!(server));
      if (reply.status === "none") return config;
      if (reply.status === "authorized") return mergeHeaders(config, reply.headers);
    } catch { /* 授权故障与拒绝均不自动重试。 */ }
    return undefined;
  }

  async open(): Promise<void> {
    if (!this.pool.track(this)) return this.close("retired");
    const scope = this.options.connectionScope;
    const cancel = () => { void this.close("stale"); };
    const raw = this.options.servers[this.name];
    try {
      const binding = scope?.bind(this.name, transportOf(raw), {
        retry: (stillOwner) => this.connection?.retry(this, stillOwner) ?? false,
        invalidate: () => this.close("stale"),
      });
      if (this.signal.aborted) {
        observe(() => binding?.close());
        return;
      }
      this.binding = binding;
      if (scope?.buildSignal?.aborted || (scope && !this.binding)) return this.close("stale");
      scope?.buildSignal?.addEventListener("abort", cancel, { once: true });
      if (raw?.disabled === true) return this.local("off", "disabled");
      if (!this.name.trim() || !isMcpServerEntry(raw)) return this.local("failure", "invalid");
      const computer = this.options.isComputerEnabled?.();
      if (computer === false && isComputerCapability(this.name, raw)) return this.local("off", "restricted");
      this.source = fingerprint(raw);
      if (!await this.current()) return;
      // 授权可能需要长时间等待，先冻结来源和目录，批准后再核对同一份身份。
      const partition = this.binding?.partition;
      const snapshot = structuredClone(raw);
      const identity = await active(this.signal, () => connectionIdentity(this.name, snapshot, scope, partition, computer));
      this.matches = async () => await identity.current() && this.binding?.partition === partition &&
        this.options.connectionScope === scope &&
        (!isComputerCapability(this.name, snapshot) || this.options.isComputerEnabled?.() !== false);
      const config = await this.authorize(snapshot);
      if (!config) return this.local("failure", "unauthorized");
      if (!await this.current()) return;
      this.connection = this.pool.acquire(identity.key(config), config);
      await active(this.signal, () => this.connection!.add(this));
    } catch {
      if (!this.signal.aborted) this.local("failure", "invalid");
    } finally {
      scope?.buildSignal?.removeEventListener("abort", cancel);
    }
  }

  close(reason: "stale" | "retired"): Promise<void> {
    if (this.closing) return this.closing;
    if (this.signal.aborted) return Promise.resolve();
    this.abort.abort();
    this.tools.dispose();
    this.pool.forget(this);
    const old = this.connection;
    this.connection = undefined;
    this.closing = old?.remove(this) ?? Promise.resolve();
    const binding = this.binding;
    this.binding = undefined;
    this.matches = undefined;
    observe(() => binding?.publish({
      state: "idle", reason, attempts: this.status?.attempts ?? 0, users: 0, canRetry: false,
    }));
    observe(() => binding?.close());
    return this.closing;
  }
}

import type { ToolContext } from "@innocenceharness/harness-tools";
import type {
  ConnectionFailureKind, ConnectionUpdate, ExtensionClient, TransportEvents,
} from "./connections";
import { createClient, failureKind } from "./transport";
import { cancelled, ConnectionFailure } from "./connectionFailure";
import type { ServerOptions } from "./connection-options";
import type { ConnectionSubscription } from "./connection-subscription";
import { active, initialize, listTools, type ListedTool } from "./connection-protocol";
import { ConnectionCalls, unavailable } from "./connection-calls";

const backoff = [1, 2, 4, 8, 16];

interface Generation {
  abort: AbortController;
  calls: ConnectionCalls;
  client?: ExtensionClient;
  dirty: boolean;
  ready: boolean;
}

async function release(client: ExtensionClient): Promise<void> {
  try { await client.dispose(); } catch {
    try { client.stop(); } catch { /* 不传播传输异常。 */ }
  }
}

/** 每个有效身份与配置只有一条连接、握手和退避路径。授权、工具与输入归各订阅所有。 */
export class SharedConnection {
  private readonly members = new Set<ConnectionSubscription>();
  private status: Omit<ConnectionUpdate, "users"> =
    { state: "idle", reason: "firstTry", attempts: 0, canRetry: false };
  private generation?: Generation;
  private catalogue?: ListedTool[];
  private work?: Promise<void>;
  private timer?: ReturnType<typeof setTimeout>;
  private checking = false;

  constructor(
    private readonly config: ServerOptions,
    private readonly retire: (closing: Promise<void>) => void,
    private closing: Promise<void> = Promise.resolve(),
  ) {}

  add(member: ConnectionSubscription): Promise<void> | undefined {
    this.members.add(member);
    if (this.status.state === "idle") this.begin("firstTry");
    else {
      if (this.catalogue) this.register(member, this.catalogue);
      this.publish();
    }
    return this.work;
  }

  remove(member: ConnectionSubscription): Promise<void> | undefined {
    this.members.delete(member);
    if (this.members.size) {
      this.publish();
      return;
    }
    this.cancelTimer();
    this.disconnect();
    this.retire(this.closing);
    return this.closing;
  }

  private publish(): void {
    const users = new Set([...this.members].map((member) => member.member)).size;
    for (const member of this.members) member.publish({ ...this.status, users });
  }

  private cancelTimer() {
    if (this.timer !== undefined) clearTimeout(this.timer);
    this.timer = undefined;
  }

  private schedule(nextRetryAt: number): void {
    this.timer = setTimeout(() => {
      if (this.members.size && !this.checking) this.begin("automatic");
    }, Math.max(0, nextRetryAt - Date.now()));
  }

  async retry(member: ConnectionSubscription, stillOwner?: () => boolean): Promise<boolean> {
    if (this.checking || !this.status.canRetry || !this.members.has(member)) return false;
    this.checking = true;
    const before = this.status;
    this.cancelTimer();
    try {
      if (!await member.current() || before !== this.status || !this.members.has(member) || stillOwner?.() === false) return false;
      this.begin("manual");
      return true;
    } finally {
      this.checking = false;
      if (this.status === before && this.members.size && before.nextRetryAt !== undefined) {
        this.schedule(before.nextRetryAt);
      }
    }
  }

  private begin(reason: "firstTry" | "manual" | "automatic"): void {
    this.cancelTimer();
    const attempts = reason === "firstTry" ? 0 : this.status.attempts + 1;
    this.status = { state: "working", reason, attempts, canRetry: false };
    const link: Generation = { abort: new AbortController(), calls: new ConnectionCalls(), dirty: false, ready: false };
    this.generation = link;
    this.work = this.connect(link);
    this.publish();
  }

  private async current(link: Generation): Promise<boolean> {
    if (this.generation !== link) return false;
    await Promise.all([...this.members].map((member) => member.current()));
    return this.generation === link && this.members.size > 0;
  }

  private events(link: Generation): TransportEvents {
    return {
      current: () => this.current(link),
      closed: (reason) => this.fail(link, reason),
      toolsChanged: () => {
        if (this.generation !== link) return;
        link.dirty = true;
        if (!this.catalogue) return;
        this.withdraw();
        this.status = { ...this.status, state: "working", reason: "checking" };
        this.publish();
        this.work = this.refresh(link).catch((error) => this.fail(link, failureKind(error)));
      },
      elicit: (form, signal) => this.generation === link
        ? link.calls.elicit(form, signal) : Promise.resolve({ action: "cancel" }),
      rejected: (reason) => { if (this.generation === link) link.calls.rejected(reason); },
    };
  }

  private async connect(link: Generation): Promise<void> {
    try {
      await this.closing;
      if (!await this.current(link)) return;
      const signal = link.abort.signal;
      const client = createClient(this.config, this.events(link));
      if (signal.aborted) return release(client);
      link.client = client;
      await active(signal, async () => {
        await client.start();
        if (signal.aborted && !client.isExited) await release(client);
        signal.throwIfAborted();
        await initialize(client, this.config.protocolVersion, signal);
      });
      await this.refresh(link);
    } catch (error) {
      this.fail(link, failureKind(error));
    }
  }

  private async refresh(link: Generation): Promise<void> {
    const client = link.client!;
    const signal = link.abort.signal;
    let listed: ListedTool[];
    let passes = 0;
    do {
      // 一轮列举中收到的更新合并为一次重读，持续自触发的服务不能占住会话。
      if (++passes > 8) throw new ConnectionFailure("protocol");
      link.dirty = false;
      listed = await active(signal, () => listTools(client, signal));
      if (!await this.current(link)) return;
      if (client.isExited) throw new ConnectionFailure("disconnected");
    } while (link.dirty);
    this.catalogue = listed;
    link.ready = true;
    for (const member of this.members) this.register(member, listed);
    this.status = { ...this.status, state: "on", reason: "ready" };
    this.publish();
  }

  private register(member: ConnectionSubscription, catalogue: ListedTool[]): void {
    try {
      member.tools.update(catalogue, (expected, name, args, ctx) =>
        this.call(member, catalogue, expected, name, args, ctx));
    } catch {
      void member.close("stale");
    }
  }

  private async call(
    member: ConnectionSubscription, catalogue: ListedTool[], expected: string,
    name: string, args: Record<string, unknown>, ctx: ToolContext,
  ) {
    const link = this.generation;
    if (!link?.client || !this.members.has(member) || this.catalogue !== catalogue) return unavailable();
    const signal = AbortSignal.any([ctx.signal, member.signal, link.abort.signal]);
    const current = await active(signal, () => member.current()).catch(() => false);
    if (ctx.signal.aborted) throw cancelled();
    if (!current || signal.aborted || this.generation !== link || this.catalogue !== catalogue) return unavailable();
    if (!member.allows(ctx, expected, name)) return unavailable();
    if (link.client.isExited) {
      this.fail(link, "disconnected");
      return unavailable();
    }
    return link.calls.execute(link.client, link.abort.signal, member, expected, name, args, ctx,
      (reason) => this.fail(link, reason));
  }

  private withdraw(): void {
    this.catalogue = undefined;
    for (const member of this.members) member.tools.clear();
  }

  private disconnect(): void {
    const link = this.generation;
    this.generation = undefined;
    this.withdraw();
    link?.abort.abort();
    if (link?.client) this.closing = release(link.client);
  }

  private fail(link: Generation, reason: ConnectionFailureKind): void {
    if (this.generation !== link) return;
    const attempts = link.ready ? 0 : this.status.attempts;
    this.disconnect();
    const transient = reason === "disconnected" || reason === "timeout" || reason === "unavailable";
    const delay = backoff[attempts];
    if (transient && delay && this.members.size) {
      const nextRetryAt = Date.now() + delay * 1000;
      this.status = { state: "backoff", reason, attempts, canRetry: true, nextRetryAt };
      this.schedule(nextRetryAt);
    } else {
      this.status = { state: "failure", reason: transient ? "exhausted" : reason, attempts, canRetry: transient };
    }
    this.publish();
  }
}

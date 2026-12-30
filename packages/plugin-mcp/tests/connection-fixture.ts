import { Context } from "@innocenceharness/kernel";
import { LoggerPlugin } from "@innocenceharness/kernel-logger";
import { createExecutionScope, ToolsPlugin, type ToolContext } from "@innocenceharness/harness-tools";
import { vi } from "vitest";
import {
  createMcpPlugin, type ConnectionBinding, type ConnectionControl, type ConnectionPoolOwner,
  type ConnectionScope, type ConnectionUpdate, type ExtensionClient, type McpPluginOptions, type TransportEvents,
} from "../src";
import { createClient } from "../src/transport";

export function deferred<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

export class FakeTransport implements ExtensionClient {
  isExited = false;
  initialize = { protocolVersion: "2025-06-18", capabilities: {}, serverInfo: { name: "test", version: "1" } };
  start = vi.fn(async () => {});
  notify = vi.fn();
  list = vi.fn(async (_cursor?: string): Promise<unknown> => ({ tools: [{ name: "echo" }] }));
  call = vi.fn(async (_signal: AbortSignal, _args: unknown): Promise<unknown> => ({
    content: [{ type: "text", text: "done" }],
  }));

  constructor(readonly events: TransportEvents, readonly options: Parameters<typeof createClient>[0]) {}

  async request<T>(method: string, params?: unknown, options?: { signal?: AbortSignal }): Promise<T> {
    if (method === "initialize") return this.initialize as T;
    if (method === "tools/list") return await this.list((params as { cursor?: string }).cursor) as T;
    if (method === "tools/call") return await this.call(options!.signal!, params) as T;
    throw new Error("Unexpected request");
  }

  dispose = vi.fn(async () => { this.isExited = true; });
  stop = vi.fn(() => { this.isExited = true; });
}

interface FixtureOptions {
  context?: Context;
  member?: string;
  root?: string;
  partition?: string;
  signal?: AbortSignal;
  current?: ConnectionBinding["current"];
  authorize?: ConnectionBinding["authorize"];
  elicit?: ConnectionBinding["elicit"];
  ownsInvocation?: ConnectionScope["ownsInvocation"];
  options?: Partial<McpPluginOptions>;
}

export const local = { command: "unused-test-process" };
export const echo = "mcp__sample__echo";
export const toolContext = (sessionId = "a", signal = new AbortController().signal, name = echo): ToolContext => ({
  scope: createExecutionScope(name, undefined, { sessionId, routeId: "main" }),
  workspaceRoot: process.cwd(), log() {}, signal,
});
export const question = { purpose: "Test input", fields: [
  { key: "value", question: "Continue?", options: [{ label: "Yes", value: true }, { label: "No", value: false }] },
] };

export function fixture(configure?: (client: FakeTransport, index: number) => void) {
  const clients: FakeTransport[] = [];
  vi.mocked(createClient).mockImplementation((options, events) => {
    const client = new FakeTransport(events!, options);
    clients.push(client);
    configure?.(client, clients.length - 1);
    return client;
  });
  return { ...kernels(), clients };
}

export function kernels() {
  const contexts: Context[] = [];
  const factories = new Set<() => ConnectionPoolOwner>();
  let pool: ConnectionPoolOwner | undefined;
  const mount = async (overrides: FixtureOptions = {}) => {
    const updates: ConnectionUpdate[] = [];
    const observers = new Set<(update: ConnectionUpdate) => void>();
    const close = vi.fn();
    const controllers: ConnectionControl[] = [];
    const scope: ConnectionScope = {
      member: overrides.member ?? "a", workspaceRoot: overrides.root ?? process.cwd(),
      ownsInvocation: overrides.ownsInvocation ?? ((execution) =>
        execution.sessionId === (overrides.member ?? "a") && execution.routeId === "main" && !execution.taskId),
      buildSignal: overrides.signal,
      getPool<T extends ConnectionPoolOwner>(create: () => T): T {
        factories.add(create);
        pool ??= create();
        return pool as T;
      },
      bind(_name, _transport, control) {
        controllers.push(control);
        return {
          partition: overrides.partition ?? "common",
          current: overrides.current ?? (() => true), publish(update) {
            updates.push(update);
            for (const observe of observers) observe(update);
          },
          authorize: overrides.authorize, elicit: overrides.elicit, close,
        };
      },
    };
    const ctx = overrides.context ?? new Context();
    if (!overrides.context) {
      contexts.push(ctx);
      await ctx.plugin(LoggerPlugin);
      await ctx.plugin(ToolsPlugin);
    }
    await ctx.plugin(createMcpPlugin({ connectionScope: scope, servers: { sample: local }, ...overrides.options }));
    return {
      ctx, updates, close, control: controllers[0], state: () => updates.at(-1),
      when: (predicate: (update: ConnectionUpdate) => boolean) => new Promise<void>((resolve) => {
        const check = (update: ConnectionUpdate) => {
          if (!predicate(update)) return;
          observers.delete(check);
          resolve();
        };
        observers.add(check);
        if (updates.length) check(updates[updates.length - 1]);
      }),
      get: (name = echo) => ctx.tools.get(name), release: () => ctx.fiber.dispose(),
    };
  };
  const drain = async () => {
    await pool?.dispose();
    await Promise.all(contexts.splice(0).map((ctx) => ctx.fiber.dispose()));
  };
  return { factories, mount, drain, shutdown: () => pool?.dispose() };
}

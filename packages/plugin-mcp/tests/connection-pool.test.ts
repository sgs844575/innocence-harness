import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ConnectionFailure } from "../src/connectionFailure";
import { deferred, echo, fixture, local, toolContext } from "./connection-fixture";

vi.mock("../src/transport", async (original) => ({
  ...await original<typeof import("../src/transport")>(), createClient: vi.fn(),
}));

let env: ReturnType<typeof fixture>;
beforeEach(() => { env = fixture(); });
afterEach(async () => { await env.drain(); vi.useRealTimers(); vi.unstubAllEnvs(); });

describe("真实订阅与工具归属", () => {
  it("并发同源只握手一次，重复路由按不同会话计，解除和关闭不能复活", async () => {
    const [a, route, b] = await Promise.all([env.mount(), env.mount(), env.mount({ member: "b" })]);
    expect(env.factories.size).toBe(1);
    expect(env.clients).toHaveLength(1);
    const [client] = env.clients;
    expect(client.start).toHaveBeenCalledOnce();
    expect(client.list).toHaveBeenCalledOnce();
    expect(a.state()).toMatchObject({ state: "on", attempts: 0, users: 2, tools: 1, canRetry: false });
    expect(b.get()).not.toBe(a.get());
    const old = a.get()!;
    const stale = a.control;
    const retiring = stale.invalidate();
    expect(a.get()).toBeUndefined();
    await retiring;
    expect(a.close).toHaveBeenCalledOnce();
    expect(a.state()).toMatchObject({ reason: "stale", users: 0 });
    expect(await stale.retry()).toBe(false);
    expect((await old.execute({}, toolContext())).isError).toBe(true);
    expect(client.call).not.toHaveBeenCalled();
    await route.release();
    expect(b.state()?.users).toBe(1);
    expect(client.dispose).not.toHaveBeenCalled();
    expect((await b.get()!.execute({}, toolContext("b"))).content).toBe("done");
    await env.shutdown();
    expect(b.close).toHaveBeenCalledOnce();
    expect(b.get()).toBeUndefined();
    expect(client.dispose).toHaveBeenCalledOnce();
    client.events.toolsChanged();
    client.events.closed("disconnected");
    expect(await b.control.retry()).toBe(false);
    expect(env.clients).toHaveLength(1);
  });

  it("按真实项目、来源权限、有效环境、目录与配置隔离，未知边界不共享", async () => {
    await env.mount();
    await env.mount({ root: process.cwd() + "/packages" });
    await env.mount({ partition: "other" });
    await env.mount({ partition: "" });
    await env.mount({ partition: "" });
    await env.mount({ options: { servers: { sample: { ...local, args: ["private"] } } } });
    await env.mount({ options: { servers: { sample: { ...local, cwd: "packages" } } } });
    await env.mount({ options: { servers: { sample: { ...local, env: { PRIVATE: "sample" } } } } });
    vi.stubEnv("FIXTURE_ENV", "changed");
    await env.mount();
    expect(env.clients).toHaveLength(9);
  });

  it("授权在绑定之后，每份订阅分别批准，实际授权头不同绝不复用", async () => {
    const legacy = vi.fn();
    const options = { servers: { sample: { url: "https://server.invalid/path" } }, authorizeServer: legacy };
    const withToken = (token: string) => env.mount({
      options, authorize: async (_, signal) => {
        expect(signal.aborted).toBe(false);
        return { status: "authorized", headers: { authorization: token } };
      },
    });
    const first = await withToken("one");
    await withToken("two");
    await withToken("one");
    expect(env.clients).toHaveLength(2);
    expect(first.updates.some((update) => update.state === "auth")).toBe(true);
    expect(legacy).not.toHaveBeenCalled();
    const denied = await env.mount({ options, authorize: async () => ({ status: "declined", reason: "secret" }) });
    expect(denied.state()).toMatchObject({ state: "failure", reason: "unauthorized", canRetry: false });
    expect(JSON.stringify(denied.updates)).not.toMatch(/secret|server\.invalid/);
    expect(await denied.control.retry()).toBe(false);
    expect(env.clients).toHaveLength(2);
  });

  it("构建中断撤销尚未完成的授权，迟到批准不启动，成功订阅不受首轮后续停止影响", async () => {
    const controller = new AbortController();
    const started = deferred<AbortSignal>();
    const late = deferred();
    const pending = env.mount({
      signal: controller.signal, options: { servers: { sample: { url: "https://server.invalid" } } },
      async authorize(_, signal) { started.resolve(signal); await late.promise; return { status: "none" }; },
    });
    const signal = await started.promise;
    controller.abort();
    expect(signal.aborted).toBe(true);
    const aborted = await pending;
    expect(aborted.close).toHaveBeenCalledOnce();
    late.resolve();
    expect(env.clients).toHaveLength(0);
    const controller2 = new AbortController();
    const actual = await env.mount({ signal: controller2.signal });
    controller2.abort();
    expect(actual.get()).toBeDefined();
  });

  it("未提供共享端口时仍由每个插件独占、单独释放", async () => {
    const a = await env.mount({ options: { connectionScope: undefined } });
    const b = await env.mount({ options: { connectionScope: undefined } });
    expect(env.clients).toHaveLength(2);
    await a.release();
    expect(env.clients[0].dispose).toHaveBeenCalledOnce();
    expect(b.get()).toBeDefined();
    expect(env.clients[1].dispose).not.toHaveBeenCalled();
  });
});

describe("连接恢复", () => {
  it("单一路径退避 1、2、4、8、16 秒，用尽后只允许一次手动重试", async () => {
    vi.useFakeTimers();
    env = fixture((client, index) => {
      if (index < 6) client.start.mockRejectedValue(new ConnectionFailure("unavailable"));
    });
    const a = await env.mount();
    for (const [attempts, delay] of [1, 2, 4, 8, 16].entries()) {
      expect(a.state()).toMatchObject({
        state: "backoff", nextRetryAt: Date.now() + delay * 1000, canRetry: true, attempts,
      });
      await vi.advanceTimersByTimeAsync(delay * 1000);
      await a.when((update) => update.attempts === attempts + 1 && update.state !== "working");
    }
    expect(a.state()).toMatchObject({ state: "failure", reason: "exhausted", attempts: 5, canRetry: true });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(env.clients).toHaveLength(6);
    const attempts = await Promise.all([a.control.retry(), a.control.retry()]);
    expect(attempts.sort()).toEqual([false, true]);
    await a.when((update) => update.state === "on");
    expect(env.clients).toHaveLength(7);
    expect(a.state()).toMatchObject({ state: "on", attempts: 6 });
    env.clients[6].events.closed("disconnected");
    expect(a.state()).toMatchObject({ state: "backoff", attempts: 0 });
    await a.release();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(env.clients).toHaveLength(7);
  });

  it("掉线立即撤回旧工具，手动重试取消定时器、更新清单，不能重播未完成操作", async () => {
    vi.useFakeTimers();
    const a = await env.mount();
    const b = await env.mount({ member: "b" });
    const first = env.clients[0];
    const entered = deferred<AbortSignal>();
    const late = deferred();
    first.call.mockImplementationOnce(async (signal) => {
      entered.resolve(signal);
      await late.promise;
      return { content: [{ text: "secret response" }] };
    });
    const old = a.get()!;
    const call = old.execute({}, toolContext());
    const signal = await entered.promise;
    first.events.closed("disconnected");
    expect(a.get()).toBeUndefined();
    expect(b.get()).toBeUndefined();
    expect(signal.aborted).toBe(true);
    expect((await call).isError).toBe(true);
    expect(await b.control.retry()).toBe(true);
    await vi.advanceTimersByTimeAsync(2_000);
    await b.when((update) => update.state === "on");
    late.resolve();
    expect(env.clients).toHaveLength(2);
    expect(a.get()).toBeDefined();
    expect(first.call).toHaveBeenCalledOnce();
    expect((await old.execute({}, toolContext())).isError).toBe(true);
    expect(env.clients[1].call).not.toHaveBeenCalled();
    expect(a.get()?.name).toBe(echo);
  });

  it.each(["invalid", "unauthorized", "protocol"] as const)("明确 %s 失败不安排重复尝试", async (kind) => {
    vi.useFakeTimers();
    env = fixture((client) => client.start.mockRejectedValue(new ConnectionFailure(kind)));
    const a = await env.mount();
    expect(a.state()).toMatchObject({ state: "failure", reason: kind, canRetry: false });
    expect(await a.control.retry()).toBe(false);
    await vi.advanceTimersByTimeAsync(32_000);
    expect(env.clients).toHaveLength(1);
  });
});

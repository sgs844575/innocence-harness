import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { mkdir, mkdtemp, rename, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deferred, fixture, local, toolContext } from "./connection-fixture";
import { ConnectionFailure } from "../src/connectionFailure";

vi.mock("../src/transport", async (original) => ({
  ...await original<typeof import("../src/transport")>(), createClient: vi.fn(),
}));
let env: ReturnType<typeof fixture>;
beforeEach(() => { vi.useFakeTimers(); env = fixture(); });
afterEach(async () => { await env.drain(); vi.useRealTimers(); });

it("按页读完才登记，实时变更覆盖同名定义、移除旧项并支持空清单", async () => {
  env = fixture((client) => client.list.mockImplementation(async (cursor) =>
    cursor ? { tools: [{ name: "last" }] } : { tools: [{ name: "echo" }], nextCursor: "second" },
  ));
  const a = await env.mount();
  const [client] = env.clients;
  const old = a.get()!;
  expect(a.state()?.tools).toBe(2);
  const hold = deferred();
  client.list.mockImplementation(async (cursor) => {
    if (!cursor) return { tools: [{ name: "echo", description: "updated" }], nextCursor: "next" };
    await hold.promise;
    return { tools: [{ name: "new" }] };
  });
  client.events.toolsChanged();
  expect(a.get()).toBeUndefined();
  expect(a.get("mcp__sample__last")).toBeUndefined();
  expect((await old.execute({}, toolContext())).isError).toBe(true);
  await vi.advanceTimersByTimeAsync(0);
  expect(a.get()).toBeUndefined();
  hold.resolve();
  await a.when((update) => update.state === "on");
  expect(a.get()?.description).toBe("updated");
  expect(a.get("mcp__sample__new")).toBeDefined();
  expect((await old.execute({}, toolContext())).isError).toBe(true);
  expect(client.call).not.toHaveBeenCalled();
  client.list.mockResolvedValue({ tools: [] });
  client.events.toolsChanged();
  await a.when((update) => update.state === "on");
  expect(a.get()).toBeUndefined();
  expect(a.state()).toMatchObject({ state: "on", reason: "empty", tools: 0 });
});

it.each(["cursor", "same", "schema", "missing"])("清单不完整时拒绝半份工具（%s）", async (failure) => {
  env = fixture((client) => client.list.mockImplementation(async (cursor) => {
    if (!cursor) return { tools: [{ name: "echo" }], nextCursor: "page" };
    if (failure === "cursor") return { tools: [], nextCursor: "page" };
    if (failure === "same") return { tools: [{ name: "echo" }] };
    if (failure === "schema") return { tools: [{ name: "bad", inputSchema: { type: "boolean" } }] };
    return {};
  }));
  const a = await env.mount();
  expect(a.state()).toMatchObject({ state: "failure", reason: "protocol", canRetry: false });
  expect(a.get()).toBeUndefined();
  expect(env.clients[0].dispose).toHaveBeenCalledOnce();
  expect(env.clients[0].list).toHaveBeenCalledTimes(2);
});

it("列举期间再次变更时仅发布最终清单，持续自触发不能形成无限握手", async () => {
  env = fixture((client) => {
    let generation = 0;
    client.list.mockImplementation(async () => {
      if (++generation <= 2) {
        client.events.toolsChanged();
        client.events.toolsChanged();
      }
      return { tools: [{ name: "revision-" + generation }] };
    });
  });
  const a = await env.mount();
  expect(a.get("mcp__sample__revision-3")).toBeDefined();
  expect(a.updates.filter((update) => update.state === "on")).toHaveLength(1);
  const [client] = env.clients;
  let remaining = 100;
  client.list.mockImplementation(async () => {
    if (remaining-- > 0) client.events.toolsChanged();
    return { tools: [] };
  });
  client.events.toolsChanged();
  await a.when((update) => update.state === "failure" || update.state === "on");
  expect(a.state()).toMatchObject({ state: "failure", reason: "protocol" });
  expect(remaining).toBeGreaterThan(0);
});

it("过期配置与权限立即移除对应工具且不能重连，仍有效的共享者独立恢复", async () => {
  let current = true;
  const options = { servers: { sample: { ...local } } };
  const a = await env.mount({ options });
  const b = await env.mount({ current: () => current });
  const c = await env.mount({ member: "c" });
  env.clients[0].events.closed("disconnected");
  options.servers.sample.command = "changed";
  current = false;
  expect(await b.control.retry()).toBe(false);
  expect(b.close).toHaveBeenCalledOnce();
  await vi.advanceTimersByTimeAsync(1_000);
  await c.when((update) => update.state === "on");
  expect(a.close).toHaveBeenCalledOnce();
  expect(a.get()).toBeUndefined();
  expect(b.get()).toBeUndefined();
  expect(c.get()).toBeDefined();
  expect(c.state()?.users).toBe(1);
  expect(env.clients).toHaveLength(2);
});

it("重试时重新核实当前权限，不重新授权，收到未授权响应后停下", async () => {
  const authorize = vi.fn(async () => ({ status: "authorized" as const, headers: { authorization: "sample" } }));
  env = fixture((client, index) => {
    if (index) client.start.mockRejectedValue(new ConnectionFailure("unauthorized"));
  });
  const a = await env.mount({ options: { servers: { sample: { url: "https://server.invalid" } } }, authorize });
  env.clients[0].events.closed("timeout");
  await vi.advanceTimersByTimeAsync(32_000);
  await a.when((update) => update.state === "failure");
  expect(a.state()).toMatchObject({ state: "failure", reason: "unauthorized", attempts: 1, canRetry: false });
  expect(authorize).toHaveBeenCalledOnce();
  expect(env.clients).toHaveLength(2);
});

it("手动重试期间先撤定时器，等待新权限核实时不能启动另一条握手", async () => {
  const wait = deferred<boolean>();
  let hold = false;
  const a = await env.mount({ current: () => hold ? wait.promise : true });
  env.clients[0].events.closed("timeout");
  hold = true;
  const retry = a.control.retry();
  await vi.advanceTimersByTimeAsync(1_000);
  expect(a.updates.some((update) => update.reason === "automatic")).toBe(false);
  hold = false;
  wait.resolve(true);
  expect(await retry).toBe(true);
  await a.when((update) => update.state === "on");
  expect(env.clients).toHaveLength(2);
  expect(a.state()).toMatchObject({ state: "on", attempts: 1 });
});

it("最后一位使用者释放时撤销未完成握手，晚到的成功不能安装工具", async () => {
  const entered = deferred();
  const late = deferred();
  env = fixture((client) => client.start.mockImplementation(async () => { entered.resolve(); await late.promise; }));
  const opening = env.mount();
  await entered.promise;
  await env.shutdown();
  const a = await opening;
  expect(a.close).toHaveBeenCalledOnce();
  const [client] = env.clients;
  expect(client.dispose).toHaveBeenCalledOnce();
  late.resolve();
  await vi.advanceTimersByTimeAsync(0);
  expect(client.list).not.toHaveBeenCalled();
  expect(a.get()).toBeUndefined();
  expect(await a.control.retry()).toBe(false);
});

it("单独一份配置坏掉不阻断其他服务，不自动复试停用或无权限的配置", async () => {
  const a = await env.mount({ options: { servers: { sample: { command: "" } } } });
  const b = await env.mount({ options: { servers: { sample: { ...local, disabled: true } } } });
  const c = await env.mount({ options: {
    servers: { sample: { ...local, capability: "computer" } }, isComputerEnabled: () => false,
  } });
  expect(a.state()).toMatchObject({ state: "failure", reason: "invalid", canRetry: false });
  expect(b.state()).toMatchObject({ state: "off", reason: "disabled", canRetry: false });
  expect(c.state()).toMatchObject({ state: "off", reason: "restricted", canRetry: false });
  await env.mount();
  expect(env.clients).toHaveLength(1);
});

it("同一归属的旧客户端关闭尚未结束时不能并发启动替代客户端", async () => {
  const original = await env.mount();
  const old = env.clients[0];
  const held = deferred();
  old.dispose.mockImplementation(async () => { await held.promise; old.isExited = true; });
  const invalidating = original.control.invalidate();
  const checked = deferred();
  let checks = 0;
  const request = env.mount({ member: "new", current: () => {
    if (++checks === 2) checked.resolve();
    return true;
  } });
  await checked.promise;
  await vi.advanceTimersByTimeAsync(0);
  const before = env.clients.length;
  held.resolve();
  await invalidating;
  const next = await request;
  expect(before).toBe(1);
  expect(next.get()).toBeDefined();
  expect(env.clients).toHaveLength(2);
});

it.each(["root", "cwd", "retry"])("同名替换原目录后，禁止将旧身份带到调用或重连（%s）", async (mode) => {
  const temp = await mkdtemp(join(tmpdir(), "connection-identity-"));
  const original = join(temp, "work");
  try {
    await mkdir(original);
    const a = await env.mount(mode === "root" ? { root: original } : {
      options: { servers: { sample: { ...local, cwd: original } } },
    });
    const old = a.get()!;
    if (mode === "retry") env.clients[0].events.closed("disconnected");
    await rename(original, join(temp, "retained"));
    await mkdir(original);
    if (mode === "retry") {
      expect(await a.control.retry()).toBe(false);
    } else {
      const workspaceRoot = mode === "root" ? original : process.cwd();
      expect((await old.execute({}, { ...toolContext(), workspaceRoot })).isError).toBe(true);
    }
    expect(a.close).toHaveBeenCalledOnce();
    expect(a.get()).toBeUndefined();
    expect(env.clients[0].call).not.toHaveBeenCalled();
    expect(env.clients).toHaveLength(1);
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
});

it("等待授权时原项目被同名替换，不把刚批准的凭据交给新的项目", async () => {
  const temp = await mkdtemp(join(tmpdir(), "connection-auth-"));
  const root = join(temp, "current");
  try {
    await mkdir(root);
    const member = await env.mount({
      root, options: { servers: { sample: { url: "https://server.invalid" } } },
      async authorize() {
        await rename(root, join(temp, "original"));
        await mkdir(root);
        return { status: "authorized", headers: { authorization: "sensitive" } };
      },
    });
    expect(env.clients).toHaveLength(0);
    expect(member.close).toHaveBeenCalledOnce();
    expect(member.state()?.reason).toBe("stale");
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
});

it("核实宿主许可期间用户停止，不等待迟到的许可或发送请求", async () => {
  const entered = deferred();
  const host = deferred<boolean>();
  let held = false;
  const a = await env.mount({ current() {
    if (!held) return true;
    entered.resolve();
    return host.promise;
  } });
  held = true;
  const stop = new AbortController();
  let outcome: string | undefined;
  const pending = a.get()!.execute({}, toolContext("a", stop.signal))
    .catch((error) => { outcome = error.name; });
  await entered.promise;
  stop.abort();
  await vi.advanceTimersByTimeAsync(0);
  const immediate = outcome;
  host.resolve(true);
  await pending;
  expect(immediate).toEqual("AbortError");
  expect(env.clients[0].call).not.toHaveBeenCalled();
});

it("同名服务的原连接离线时其他来源重读清单不能接管，恢复后仅原订阅可执行", async () => {
  const a = await env.mount();
  const old = a.get()!;
  const b = await env.mount({ partition: "second", context: a.ctx });
  const [first, second] = env.clients;
  expect(b.state()).toMatchObject({ state: "on", reason: "conflict", tools: 0 });
  first.events.closed("disconnected");
  second.list.mockResolvedValue({ tools: [{ name: "echo" }, { name: "other" }] });
  second.events.toolsChanged();
  await b.when((value) => value.state === "on");
  expect(b.state()).toMatchObject({ reason: "conflict", tools: 1 });
  expect(b.get()).toBeUndefined();
  expect(b.get("mcp__sample__other")).toBeDefined();
  expect((await old.execute({}, toolContext())).isError).toBe(true);
  expect(await a.control.retry()).toBe(true);
  await a.when((value) => value.state === "on");
  expect(a.get()).not.toBe(old);
  await a.get()!.execute({}, toolContext());
  expect(env.clients[2].call).toHaveBeenCalledOnce();
  await a.control.invalidate();
  second.events.toolsChanged();
  await b.when((value) => value.state === "on");
  expect(b.get()).toBeUndefined();
  expect(b.get("mcp__sample__other")).toBeDefined();
  expect(second.call).not.toHaveBeenCalled();
});

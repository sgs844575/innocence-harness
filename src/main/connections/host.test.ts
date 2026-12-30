import { expect, it, vi } from "vitest";
import type { ConnectionUpdate } from "@innocenceharness/plugin-mcp/connections";
import type { PendingRequestItem } from "../../shared/pendingRequestsIpc";
import { createConnectionHost } from "./host";

const ref = { sessionId: "one", createdAt: 1 };
const owner = (id: string) => ({ id, createdAt: 1, title: "Shared", workspaceRoot: "/project" });
const status: ConnectionUpdate = {
  state: "backoff", reason: "disconnected", nextRetryAt: 5000, attempts: 1, users: 2, canRetry: true,
};

function fixture() {
  const a = owner("one"), b = owner("two");
  const records = new Map([a, b].map(item => [item.id, item]));
  const items: PendingRequestItem[] = [];
  const retry = vi.fn(async () => true);
  const invalidate = vi.fn();
  const changed = vi.fn();
  const host = createConnectionHost({
    session: id => records.get(id), pending: () => items, changed,
    interaction: { authorize: vi.fn(), elicit: vi.fn() },
  });
  const attach = (sessionId: string, server = "index", current = async () => true) => {
    const create = host.factory({ sessionId, routeId: "main", workspaceRoot: "/project", permission: "ask" });
    const scope = create({ key: "base", describe: () => ({ source: "project", identity: "demo", current }) });
    return scope.bind(server, "stdio", { retry, invalidate });
  };
  const read = () => host.list(ref);
  return { a, b, items, records, host, retry, invalidate, changed, read, attach };
}

it("状态记录按会话区分同名服务，更新只接受安全字段，刷新不触发连接", () => {
  const f = fixture();
  const one = f.attach("one"), two = f.attach("two");
  one.publish({ ...status, headers: "private" } as ConnectionUpdate);
  two.publish({ state: "on", reason: "empty", tools: 0, attempts: 0, users: 1, canRetry: false });
  const s = f.read();
  expect(s.rows.length).toBe(1);
  expect(s.rows[0]).toMatchObject({ name: "index", state: "backoff", source: "project", users: 2, attempts: 1 });
  expect(s.sessions.map(row => row.sessionId).sort()).toEqual(["one", "two"]);
  expect(JSON.stringify(s)).not.toContain("private");
  s.rows[0].recent.length = 0;
  expect(f.read().rows[0].recent).toHaveLength(1);
  expect(f.host.list("two").rows[0]).toMatchObject({ state: "on", tools: 0 });
  expect(f.retry).not.toHaveBeenCalled();
});

it("手动重试核实版本、身份和配置，重复点击不并发，退订后回执不复活", async () => {
  const f = fixture();
  const live = f.attach("one");
  live.publish(status);
  const { connectionId, version } = f.read().rows[0];
  const req = { ...ref, connectionId, version };
  for (const bad of [{ ...req, version: version + 1 }, { ...req, sessionId: "two" }, { ...req, createdAt: 2 }])
    expect(await f.host.retry(bad)).toEqual({ ok: false });
  expect((await Promise.all([f.host.retry(req), f.host.retry(req)])).filter(value => value.ok)).toHaveLength(1);
  expect(f.retry).toHaveBeenCalledOnce();
  live.close();
  live.publish(status);
  expect(f.read().rows[0]).toMatchObject({ state: "idle", users: 0, canRetry: false });
  expect(await f.host.retry(req)).toEqual({ ok: false });
  await f.host.dispose();
});

it("配置在重试检查中变更或会话失效，丢弃旧控制与输入", async () => {
  const f = fixture();
  const stale = f.attach("one", "index", async () => false);
  stale.publish(status);
  const { connectionId, version } = f.read().rows[0];
  expect(await f.host.retry({ ...ref, connectionId, version })).toEqual({ ok: false });
  expect(f.invalidate).toHaveBeenCalledOnce();
  expect(f.retry).not.toHaveBeenCalled();
  expect(f.read().rows[0].reason).toBe("stale");
  const late = f.attach("one");
  late.publish(status);
  f.a.createdAt++;
  f.host.refresh();
  late.publish(status);
  expect(f.read()).toMatchObject({ selected: null, expired: true, rows: [] });
  expect(f.host.list("one").rows).toHaveLength(0);
  expect(await late.current()).toBe(false);
});

it("只传实际原卡引用，不泄露用途或其他会话元数据，关闭应用释放共享资源一次", async () => {
  const f = fixture();
  const create = f.host.factory({ sessionId: "one", routeId: "main", workspaceRoot: "/project", permission: "ask" });
  const scope = create({ key: "base", describe: () => ({ source: "project", identity: "test" }) });
  const pool = { dispose: vi.fn(async () => undefined) };
  const init = vi.fn(() => pool);
  expect(scope.getPool(init)).toBe(scope.getPool(init));
  const conn = scope.bind("token=private", "http", f);
  conn.publish({ ...status, state: "auth", reason: "authorizing", canRetry: false });
  const row = f.read().rows[0];
  const req = { sessionId: "one", requestId: "req", serial: 9, kind: "authorization" as const };
  const card = { ...req, connectionId: row.connectionId, title: "private", source: "main" as const, surface: "chat" as const, archived: false };
  f.items.push(card, { ...card, requestId: "other", sessionId: "two" });
  expect(f.read().rows[0].requests).toEqual([req]);
  expect(JSON.stringify(f.read())).not.toContain("private");
  await f.host.dispose();
  await f.host.dispose();
  expect(init).toHaveBeenCalledOnce();
  expect(pool.dispose).toHaveBeenCalledOnce();
  expect(await conn.current()).toBe(false);
});

it("长服务名可核对，疑似凭据仅显示稳定短号，不阻断匿名连接", async () => {
  const f = fixture();
  const name = "weekly-reports-documentation-indexer";
  f.attach("one", name);
  expect(f.read().rows[0].name).toBe(name);
  for (const input of ["密碼", "驗證碼", "pinNumber", "auth=private", "X".repeat(120)]) {
    f.attach("one", input);
    const row = f.read().rows.at(-1)!;
    expect(row.name).toMatch(/^#[0-9a-f]{8}$/);
    expect(JSON.stringify(f.read())).not.toContain(input);
    f.attach("one", input);
    expect(f.read().rows.at(-1)?.name).toBe(row.name);
  }
  await f.host.dispose();
});

it("插件最终交接前共享范围变化，拒绝原版本的重试", async () => {
  const f = fixture();
  const create = f.host.factory({ sessionId: "one", routeId: "main", workspaceRoot: "/project", permission: "ask" });
  const scope = create({ key: "base", describe: () => ({ source: "project", identity: "demo" }) });
  const control = { invalidate: f.invalidate, async retry(allowed?: () => boolean) {
    await Promise.resolve();
    binding.publish({ ...status, users: 1 });
    return allowed?.() ?? true;
  } };
  const binding = scope.bind("test", "stdio", control);
  binding.publish(status);
  const { connectionId, version } = f.read().rows[0];
  expect(await f.host.retry({ ...ref, connectionId, version })).toEqual({ ok: false });
  expect(f.read().rows[0].canRetry).toBe(true);
  await f.host.dispose();
});

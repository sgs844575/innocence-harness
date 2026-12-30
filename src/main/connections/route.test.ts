import { expect, it, vi } from "vitest";
import { DEFAULT_SETTINGS, type HarnessSettings, type PluginFactoryContext } from "@innocenceharness/harness-electron";
import { createConnectionHost } from "./host";
import { routeConnections } from "./route";

function scenario() {
  const host = createConnectionHost({
    session: id => ({ id, createdAt: 1, title: "Notes", workspaceRoot: "/repo" }),
    pending: () => [], changed: vi.fn(), interaction: { authorize: vi.fn(), elicit: vi.fn() },
  });
  const controls = { retry: vi.fn(), invalidate: vi.fn() };
  let check!: Parameters<NonNullable<PluginFactoryContext["onReuse"]>>[0];
  const base = { ...DEFAULT_SETTINGS, computerEnabled: true, permissionClassifier: false };
  let settings: HarnessSettings = base;
  const scope = { sessionId: "chat", routeId: "main", taskId: "task", invocationId: "id", toolName: "mcp__example__read" };
  const onReuse: PluginFactoryContext["onReuse"] = callback => { check = callback; };
  const factory = routeConnections(host, {
    ...scope, messageId: "turn", workspaceRoot: "/repo", settings, onReuse,
    origin: { kind: "main" }, scope, toolIndex: {} as PluginFactoryContext["toolIndex"],
  }, () => settings, () => true);
  const reusable = vi.fn(async () => true);
  const context = factory({ key: "base", reusable, describe: () => ({ source: "project", identity: "checked" }) });
  const update = async (patch: Partial<HarnessSettings>) => { settings = { ...base, ...patch }; await host.revalidate(); };
  return { host, check, context, scope, controls, reusable, update };
}

it.each([{ permissionMode: "auto" as const }, { permissionClassifier: true },
  { computerEnabled: false }, { pluginToggles: { computer: false } }])("权限撤销后旧订阅和旧重试不复活 %o", async patch => {
  const f = scenario();
  const item = f.context.bind("example", "stdio", f.controls);
  item.publish({ state: "backoff", reason: "disconnected", users: 1, attempts: 2, canRetry: true });
  const { connectionId, version } = f.host.list("chat").rows[0];
  expect(await f.check({ kind: "main" })).toBe(true);
  expect(await f.check({ kind: "background" })).toBe(false);
  await f.update(patch);
  await f.update({});
  expect(f.controls.invalidate).toHaveBeenCalledOnce();
  expect(await item.current()).toBe(false);
  expect(await f.check({ kind: "main" })).toBe(false);
  expect(await f.host.retry({ sessionId: "chat", createdAt: 1, connectionId, version })).toEqual({ ok: false });
  expect(f.controls.retry).not.toHaveBeenCalled();
  await f.host.dispose();
});

it("没有订阅时权限变化可继续复用，配置从空变为有服务时需要重建", async () => {
  const f = scenario();
  await f.update({ permissionMode: "plan" });
  expect(await f.check({ kind: "main" })).toBe(true);
  f.reusable.mockResolvedValue(false);
  expect(await f.check({ kind: "main" })).toBe(false);
  await f.host.dispose();
});

it("子调用保留真实会话、路由、任务身份，目录相同也不接纳其他来源", async () => {
  const f = scenario();
  for (const part of [{ sessionId: "else" }, { routeId: "alt" }, { taskId: undefined }, { taskId: "other" }])
    expect(f.context.ownsInvocation({ ...f.scope, ...part })).toBe(false);
  expect(f.context.ownsInvocation({ ...f.scope, parentInvocationId: "delegate" })).toBe(true);
  await f.host.dispose();
  expect(f.context.ownsInvocation(f.scope)).toBe(false);
});

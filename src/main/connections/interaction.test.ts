import { expect, it, vi } from "vitest";
import type { ConnectionForm } from "@innocenceharness/plugin-mcp/connections";
import type { AccountAuthServiceDeps } from "../accountAuth";
import { createAskUserPort } from "../askUserPort";
import { createPendingRequestsHost } from "../pendingRequestsHost";
import { createConnectionInteraction } from "./interaction";

const scope = { sessionId: "chat", routeId: "main", toolName: "mcp__docs__find", invocationId: "exact" };
const sample: ConnectionForm = {
  purpose: "Choose the scope.",
  fields: [
    { key: "kind", question: "Which notes?", options: [{ label: "New", value: "recent" }, { label: "Published", value: "public" }] },
    { key: "older", question: "Include older notes?", options: [{ label: "true", value: true }, { label: "false", value: false }] },
  ],
};
function scenario() {
  const deps: AccountAuthServiceDeps = {
    pendingQuestions: new Map(), askQueues: new Map(), send: vi.fn(), sendSettled: vi.fn(),
    tokensRoot: () => "", openExternal: vi.fn(), questionAutoContinue: () => false,
  };
  const chat = { id: "chat", title: "Items", workspaceRoot: "C:/project", createdAt: 1 };
  const pending = createPendingRequestsHost({
    session: () => chat, pendingAsks: new Map(), pendingQuestions: deps.pendingQuestions, changed: vi.fn(), archived: () => false,
  });
  deps.requests = pending;
  const owner = {
    sessionId: "chat", routeId: "main", workspaceRoot: "C:/project", permission: "ask", service: "docs",
    partition: "member", connectionId: "link", current: () => true,
  };
  const grant = () => pending.origins.record("chat", "turn", {
    type: "permission", id: "reused", toolName: scope.toolName, invocationId: scope.invocationId,
    origin: { kind: "subagent", childId: "kid", routeId: "main" }, resolution: { decision: "allow", via: "allowRule" },
  });
  const port = createConnectionInteraction(deps);
  const card = () => [...deps.pendingQuestions.values()][0]!;
  const ask = (signal = new AbortController().signal) => port.elicit(owner, sample, scope, signal);
  return { chat, grant, card, ask, owner, deps, port, pending };
}

it("同一调用可按顺序提问，窗口只回复标签，主机重建原枚举和布尔值", async () => {
  const f = scenario();
  f.grant();
  const work = f.ask();
  await Promise.resolve();
  const { event, finish } = f.card();
  expect(event).toMatchObject({ kind: "question", messageId: "turn", invocationId: "exact", origin: { kind: "subagent", childId: "kid" },
    extension: { service: "docs", connectionId: "link", purpose: "Choose the scope." } });
  expect(f.pending.list().items).toMatchObject([{ sessionId: "chat", service: "docs", connectionId: "link", connectionCreatedAt: 1 }]);
  expect(JSON.stringify(f.pending.list())).not.toMatch(/Choose|recent|older|Published|exact/);
  const answer = (value: string) => ({ answers: [
    { question: sample.fields[0].question, answers: [value] },
    { question: sample.fields[1].question, answers: ["否"] },
  ] });
  expect(() => finish(answer("public"))).toThrow();
  expect(finish(answer("Published"))).toBe(true);
  expect(finish(answer("New"))).toBe(false);
  expect(await work).toEqual({ action: "accept", content: { kind: "public", older: false } });
  const again = f.ask();
  await Promise.resolve();
  expect(f.card().event.requestId).not.toBe(event.requestId);
  expect(f.card().event.invocationId).toBe("exact");
  f.card().finish(null);
  expect(await again).toEqual({ action: "decline" });
  expect(f.deps.openExternal).not.toHaveBeenCalled();
});

it("无可靠授权、调用结束、路由或工具不匹配，一律不猜测当前窗口归属", async () => {
  const f = scenario();
  expect(await f.ask()).toEqual({ action: "cancel" });
  f.grant();
  for (const part of [{ toolName: "mcp__docs__other" }, { sessionId: "other" }, { routeId: "old" }, { invocationId: "old" }])
    expect(await f.port.elicit(f.owner, sample, { ...scope, ...part }, new AbortController().signal)).toEqual({ action: "cancel" });
  f.pending.origins.finish("chat", "exact");
  expect(await f.ask()).toEqual({ action: "cancel" });
  expect(f.deps.send).not.toHaveBeenCalled();
});

it("构建授权、接口自带的编号或伪造的问题归属不提供扩展调用定位", async () => {
  const f = scenario();
  f.grant();
  const build = {
    invocationId: "exact", messageId: "turn", origin: { kind: "subagent" as const, childId: "kid" },
    extension: { service: "docs", connectionId: "link" },
  };
  for (const source of [
    build, { ...build, kind: "question" as const, messageId: "other" },
    { ...build, kind: "question" as const, origin: { kind: "main" as const } },
  ]) {
    const ask = createAskUserPort(f.deps, f.owner, source);
    const work = ask([{ question: "Select", options: [{ label: "One" }] }], { scope, signal: new AbortController().signal });
    await Promise.resolve();
    expect(f.card().event).not.toHaveProperty("invocationId");
    f.card().finish(null);
    expect(await work).toEqual({ status: "skipped" });
  }
});

it.each(["stop", "closed", "replaced"])("撤回或迟到的回答不可进入服务 %s", async mode => {
  const f = scenario();
  f.grant();
  const stop = new AbortController();
  const work = f.ask(stop.signal);
  await Promise.resolve();
  const { finish } = f.card();
  if (mode === "stop") stop.abort();
  if (mode === "replaced") f.chat.createdAt++;
  finish({ answers: [
    { question: "Which notes?", answers: ["New"] },
    { question: "Include older notes?", answers: ["是"] },
  ] });
  if (mode === "closed") f.pending.origins.finish("chat", "exact");
  const result = await work;
  expect(result.action).not.toBe("accept");
  expect(result).not.toHaveProperty("content");
  expect(f.pending.list().items).toEqual([]);
  expect(f.deps.sendSettled).toHaveBeenCalledOnce();
});

it("长配置组同名服务从连接到清单、原卡保持可核实的区别", async () => {
  const { createConnectionHost } = await import("./host");
  const f = scenario();
  f.grant();
  const host = createConnectionHost({
    session: () => f.chat, pending: () => f.pending.list().items, changed: vi.fn(), interaction: f.port,
  });
  const labels = new Set<string>();
  for (const group of ["weekly-reports-documentation-indexer", "everyday-reports-documentation-indexer"]) {
    const attach = host.factory(f.owner);
    const binding = attach({ key: group, describe: () => ({ source: "group", group, identity: "a" }) })
      .bind("docs", "stdio", { retry: vi.fn(), invalidate: vi.fn() });
    const ready = new Promise<void>(resolve => { vi.mocked(f.deps.send).mockImplementationOnce(() => resolve()); });
    const result = binding.elicit!(sample, scope, new AbortController().signal);
    await ready;
    const card = f.card().event;
    const item = f.pending.list().items[0];
    const row = host.list("chat").rows.find(r => r.connectionId === item.connectionId)!;
    expect(row.group).toBeTruthy();
    expect(card.extension?.serviceOrigin?.group).toBe(row.group);
    expect(item.serviceOrigin?.group).toBe(row.group);
    labels.add(row.group!);
    f.card().finish(null);
    expect(await result).toEqual({ action: "decline" });
  }
  expect(labels.size).toBe(2);
  await host.dispose();
});

import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { deferred, fixture, question, toolContext } from "./connection-fixture";
import { ConnectionFailure } from "../src/connectionFailure";
import type { ConnectionReply } from "../src/connections";

vi.mock("../src/transport", async (original) => ({
  ...await original<typeof import("../src/transport")>(), createClient: vi.fn(),
}));
let env: ReturnType<typeof fixture>;
beforeEach(() => { env = fixture(); });
afterEach(async () => { await env.drain(); vi.useRealTimers(); });

const accepted: ConnectionReply = { action: "accept", content: { value: true } };
const ask = () => env.clients[0].events.elicit!(question, new AbortController().signal);

it("按唯一实际发起者提问，不用同名、数字编号或最近订阅猜测，响应仅回原代次", async () => {
  const first = vi.fn(async () => accepted);
  const second = vi.fn(async () => accepted);
  const a = await env.mount({ elicit: first });
  await env.mount({ member: "b", elicit: second });
  const [client] = env.clients;
  expect(await ask()).toEqual({ action: "decline" });
  const ctx = toolContext();
  const answers: ConnectionReply[] = [];
  client.call.mockImplementation(async () => {
    answers.push(await ask());
    return { content: [{ text: "result" }] };
  });
  expect((await a.get()!.execute({}, ctx)).content).toBe("result");
  expect(answers).toEqual([accepted]);
  expect(first).toHaveBeenCalledExactlyOnceWith(question, ctx.scope, expect.any(AbortSignal));
  expect(second).not.toHaveBeenCalled();
  expect(await ask()).toEqual({ action: "decline" });
  expect(JSON.stringify(a.updates)).not.toMatch(/value|Continue/);
});

it.each(["release", "disconnect", "stop", "server"] as const)("撤销反向卡片并屏蔽迟到答案（%s）", async (mode) => {
  vi.useFakeTimers();
  const entered = deferred<AbortSignal>();
  const response = deferred<ConnectionReply>();
  const a = await env.mount({
    elicit: (_, __, signal) => { entered.resolve(signal); return response.promise; },
  });
  const b = await env.mount({ member: "b" });
  const [client] = env.clients;
  const server = new AbortController();
  const stop = new AbortController();
  const delivered = deferred<ConnectionReply>();
  client.call.mockImplementation(async () => {
    delivered.resolve(await client.events.elicit!(question, server.signal));
    return { content: [{ text: "done" }] };
  });
  const running = a.get()!.execute({}, toolContext("a", stop.signal)).catch((error) => error.name);
  const signal = await entered.promise;
  if (mode === "release") await a.control.invalidate();
  if (mode === "disconnect") client.events.closed("disconnected");
  if (mode === "stop") stop.abort();
  if (mode === "server") server.abort();
  expect(signal.aborted).toBe(true);
  expect(await delivered.promise).toEqual({ action: "cancel" });
  if (mode === "disconnect") {
    expect(b.get()).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1_000);
    await b.when((update) => update.state === "on");
    expect(b.get()).toBeDefined();
    expect(await ask()).toEqual({ action: "cancel" });
  } else {
    expect(client.dispose).not.toHaveBeenCalled();
    expect(b.get()).toBeDefined();
  }
  response.resolve(accepted);
  const outcome = await running;
  if (mode === "stop") expect(outcome).toBe("AbortError");
  if (mode === "release" || mode === "disconnect") expect(outcome).toMatchObject({ isError: true });
});

it("两份重叠调用只剩一个也不认领迟到问题，不泄露给其他订阅", async () => {
  const elicit = vi.fn(async () => accepted);
  const a = await env.mount({ elicit });
  const b = await env.mount({ member: "b", elicit });
  const first = deferred();
  const second = deferred();
  const releaseA = deferred();
  const releaseB = deferred();
  env.clients[0].call
    .mockImplementationOnce(async () => { first.resolve(); await releaseA.promise; return {}; })
    .mockImplementationOnce(async () => { second.resolve(); await releaseB.promise; return {}; });
  const one = a.get()!.execute({}, toolContext());
  await first.promise;
  const two = b.get()!.execute({}, toolContext("b"));
  await second.promise;
  expect(await ask()).toEqual({ action: "decline" });
  expect(a.state()?.reason).toBe("ambiguous");
  releaseA.resolve();
  await one;
  expect(await ask()).toEqual({ action: "decline" });
  releaseB.resolve();
  await two;
  expect(elicit).not.toHaveBeenCalled();
});

it("此前的工具取消但服务端未结束，后一次调用不能认领它的迟到问题", async () => {
  const elicit = vi.fn(async () => accepted);
  const a = await env.mount({ elicit });
  const b = await env.mount({ member: "b", elicit });
  const started = deferred();
  const reply = deferred<ConnectionReply>();
  const late = deferred();
  env.clients[0].call
    .mockImplementationOnce(async () => { started.resolve(); await late.promise; return {}; })
    .mockImplementationOnce(async () => { reply.resolve(await ask()); return {}; });
  const stop = new AbortController();
  const first = a.get()!.execute({}, toolContext("a", stop.signal));
  await started.promise;
  stop.abort();
  await expect(first).rejects.toMatchObject({ name: "AbortError" });
  await b.get()!.execute({}, toolContext("b"));
  late.resolve();
  expect(await reply.promise).toEqual({ action: "decline" });
  expect(elicit).not.toHaveBeenCalled();
});

it("业务拒绝和协议错误不重放，不返回服务原文；已撤销的授权立即下线", async () => {
  const a = await env.mount();
  const [client] = env.clients;
  client.call.mockResolvedValueOnce({ isError: true, content: [{ text: "private" }] })
    .mockRejectedValueOnce(new ConnectionFailure("protocol", "private"))
    .mockRejectedValueOnce(new ConnectionFailure("unauthorized", "private"));
  const tool = a.get()!;
  for (let n = 0; n < 3; n++) {
    const result = await tool.execute({}, toolContext());
    expect(result.isError).toBe(true);
    expect(result.content).not.toContain("private");
    if (n < 2) expect(a.state()?.state).toBe("on");
  }
  expect(client.call).toHaveBeenCalledTimes(3);
  expect(a.get()).toBeUndefined();
  expect(a.state()).toMatchObject({ state: "failure", reason: "unauthorized", canRetry: false });
});

it("订阅工作区与工具实际工作区不同不能借用客户端", async () => {
  const a = await env.mount();
  const result = await a.get()!.execute({}, { ...toolContext(), workspaceRoot: process.cwd() + "/packages" });
  expect(result.isError).toBe(true);
  expect(env.clients[0].call).not.toHaveBeenCalled();
});

it.each([
  { sessionId: "b" }, { routeId: "other" }, { taskId: "other" }, { sessionId: undefined },
  { routeId: undefined }, { invocationId: "" }, { toolName: "other" },
])("不能跨越订阅边界或省略执行身份（%j）", async (patch) => {
  const a = await env.mount();
  const ctx = toolContext();
  const outcome = await a.get()!.execute({}, { ...ctx, scope: { ...ctx.scope, ...patch } });
  expect(outcome.isError).toBe(true);
  expect(env.clients[0].call).not.toHaveBeenCalled();
});

it("身份核验须明确通过，实际子代理保留父路由，归属改变后撤销待回答", async () => {
  let current = true;
  const ready = deferred();
  const answer = deferred<ConnectionReply>();
  const delivered = deferred<ConnectionReply>();
  const ctx = toolContext();
  const scope = { ...ctx.scope, taskId: "task", parentInvocationId: "parent" };
  const a = await env.mount({
    ownsInvocation: (real) => current && real === scope,
    elicit: async () => { ready.resolve(); return answer.promise; },
  });
  env.clients[0].call.mockImplementation(async () => {
    delivered.resolve(await ask());
    return {};
  });
  const run = a.get()!.execute({}, { ...ctx, scope });
  await ready.promise;
  current = false;
  answer.resolve(accepted);
  expect(await delivered.promise).toEqual({ action: "cancel" });
  await run;
  expect(env.clients[0].call).toHaveBeenCalledOnce();
});

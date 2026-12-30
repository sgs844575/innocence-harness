import { createServer } from "node:http";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ChatQuestionEvent, ChatQuestionResponse } from "../shared/ipc";
import {
  accountTokensRoot,
  createMcpAuthorizationPort,
  resetAccountAuthCache,
  type AccountAuthServiceDeps,
} from "./accountAuth";
import type { PendingQuestion, PendingQuestionRegistry, AskUserQueueRegistry } from "./askUserPort";
import { createAskUserPort } from "./askUserPort";
import { createPendingRequestsHost } from "./pendingRequestsHost";

const roots: string[] = [];
afterEach(async () => {
  resetAccountAuthCache();
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

function fakeDeps(overrides?: Partial<AccountAuthServiceDeps>) {
  const pendingQuestions: PendingQuestionRegistry = new Map<string, PendingQuestion>();
  const askQueues: AskUserQueueRegistry = new Map<string, Promise<void>>();
  const events: ChatQuestionEvent[] = [];
  const settled: string[] = [];
  let published!: () => void;
  const firstQuestion = new Promise<void>(resolve => { published = resolve; });
  const deps: AccountAuthServiceDeps = {
    pendingQuestions,
    askQueues,
    send: (event) => { events.push(event); published(); },
    sendSettled: (requestId) => settled.push(requestId),
    resolveMessageId: () => "msg-1",
    questionAutoContinue: () => false,
    tokensRoot: () => roots[roots.length - 1] ?? "",
    openExternal: async () => {},
    ...overrides,
  };
  return { deps, pendingQuestions, events, settled, firstQuestion };
}

describe("accountTokensRoot", () => {
  it("appends the hardened tokens directory to the data root", () => {
    expect(accountTokensRoot(path.join(tmpdir(), "innocence"))).toBe(
      path.join(tmpdir(), "innocence", "auth-tokens"),
    );
  });
});

describe("createMcpAuthorizationPort", () => {
  const serverUrl = "https://mcp.example.com/mcp";

  async function tempRoot(): Promise<string> {
    const root = await mkdtemp(path.join(tmpdir(), "account-auth-"));
    roots.push(root);
    return root;
  }

  function routeFetch() {
    return async (url: string, init?: RequestInit): Promise<Response> => {
      if (url === serverUrl) {
        const header = new Headers(init?.headers).get("authorization");
        return header === "Bearer fresh"
          ? new Response("ok")
          : new Response("denied", { status: 401, headers: { "www-authenticate": 'Bearer realm="https://rm.example.com/rm"' } });
      }
      if (url === "https://rm.example.com/rm") {
        return new Response(JSON.stringify({ authorization_servers: ["https://as.example.com"] }));
      }
      if (url === "https://as.example.com/.well-known/oauth-authorization-server") {
        return new Response(JSON.stringify({
          authorization_endpoint: "https://as.example.com/authorize",
          token_endpoint: "https://as.example.com/token",
        }));
      }
      if (url === "https://as.example.com/token") {
        return new Response(JSON.stringify({ access_token: "fresh" }));
      }
      throw new Error(`unexpected fetch ${url}`);
    };
  }

  it("runs the consent card through the ask-port registry and completes the flow", async () => {
    await tempRoot();
    const harness = fakeDeps({
      fetchImpl: routeFetch(),
      openExternal: async (authorizeUrl) => {
        const parsed = new URL(authorizeUrl);
        const redirect = parsed.searchParams.get("redirect_uri")!;
        await fetch(`${redirect}?${new URLSearchParams({ code: "g", state: parsed.searchParams.get("state")! })}`);
      },
    });
    const port = createMcpAuthorizationPort(harness.deps, { sessionId: "s1", routeId: "main" });
    const pending = port({ name: "remote", url: serverUrl });
    // 同意卡经注册表浮出：以「打开浏览器授权」应答。
    await harness.firstQuestion;
    const [entry] = [...harness.pendingQuestions.values()];
    expect(entry.event.questions[0]?.header).toBe("账号授权");
    expect(entry.event.questions[0]?.options.map((option) => option.label))
      .toEqual(["打开浏览器授权", "跳过"]);
    const response: ChatQuestionResponse = {
      answers: [{ question: entry.event.questions[0]!.question, answers: ["打开浏览器授权"] }],
    };
    entry.finish(response);
    expect(await pending).toEqual({ status: "authorized", headers: { authorization: "Bearer fresh" } });
    expect(harness.settled).toHaveLength(1);
    // 令牌已落盘：第二次直用，无新同意卡。
    const again = await port({ name: "remote", url: serverUrl });
    expect(again).toEqual({ status: "authorized", headers: { authorization: "Bearer fresh" } });
    expect(harness.events).toHaveLength(1);
    // 同一目标换工作区或授权边界时不借用刚才的令牌。
    const other = fakeDeps({ fetchImpl: vi.fn(routeFetch()), partition: "elsewhere", locale: () => "en-US" });
    const another = createMcpAuthorizationPort(other.deps, { sessionId: "s2", routeId: "main" });
    const attempt = another({ name: "remote", url: serverUrl });
    await other.firstQuestion;
    expect(other.events[0].questions[0].header).toBe("Account access");
    expect(JSON.stringify(other.events[0])).not.toContain(serverUrl);
    const first = vi.mocked(other.deps.fetchImpl!).mock.calls[0];
    expect(new Headers(first[1]?.headers).has("authorization")).toBe(false);
    Array.from(other.pendingQuestions.values())[0].finish(null);
    expect(await attempt).toMatchObject({ status: "declined" });
  });

  it("maps a skipped card to declined without touching the browser", async () => {
    await tempRoot();
    const opened: string[] = [];
    const harness = fakeDeps({
      fetchImpl: routeFetch(),
      openExternal: async (url) => { opened.push(url); },
    });
    const port = createMcpAuthorizationPort(harness.deps, { sessionId: "s1", routeId: "main" });
    const pending = port({ name: "remote", url: serverUrl });
    await harness.firstQuestion;
    [...harness.pendingQuestions.values()][0]!.finish(null);
    expect(await pending).toMatchObject({ status: "declined" });
    expect(opened).toEqual([]);
  });

  it("授权只接受当前卡的明确选择，停止构建撤下授权，不从新提问借来源", async () => {
    await tempRoot();
    const controller = new AbortController();
    const openExternal = vi.fn();
    const harness = fakeDeps({ fetchImpl: routeFetch(), openExternal });
    const requests = createPendingRequestsHost({
      pendingAsks: new Map(), pendingQuestions: harness.pendingQuestions, changed: vi.fn(), archived: () => false,
      session: (id) => ({ id, createdAt: 1, title: "Auth", workspaceRoot: "D:/Project" }),
    });
    harness.deps.requests = requests;
    const port = createMcpAuthorizationPort(harness.deps, {
      sessionId: "s1", routeId: "main",
      build: { messageId: "setup", origin: { kind: "background", routeId: "main" }, signal: controller.signal },
    });
    const request = port({ name: "remote", url: serverUrl });
    await harness.firstQuestion;
    const entry = [...harness.pendingQuestions.values()][0]!;
    expect(entry.event).toMatchObject({ kind: "authorization", messageId: "setup", origin: { kind: "background" } });
    const ordinary = createAskUserPort(harness.deps, { sessionId: "s1", routeId: "main" });
    const next = ordinary([{ question: "Continue?", options: [{ label: "Yes" }] }]);
    await Promise.resolve();
    const list = requests.list();
    expect(list.items).toMatchObject([{ kind: "authorization", source: "background" }]);
    expect(JSON.stringify(list)).not.toMatch(/remote|example|http|打开浏览器|跳过/);
    const { question, options } = entry.event.questions[0]!;
    for (const answer of [
      { question: "stale", answers: [options[0]!.label] },
      { question, answers: options.map(option => option.label) },
      { question, answers: ["other"] },
    ]) expect(() => entry.finish({ answers: [answer] })).toThrow("Invalid question response");
    controller.abort();
    expect(harness.pendingQuestions.size).toBe(0);
    expect(await request).toMatchObject({ status: "declined" });
    expect(requests.list().items).toMatchObject([{ kind: "question", source: "unknown", serial: 2 }]);
    const later = [...harness.pendingQuestions.values()][0]!;
    later.finish(null);
    expect(await next).toEqual({ status: "skipped" });
    expect(requests.list().items).toEqual([]);
    expect(openExternal).not.toHaveBeenCalled();
  });

  it("授权同意后在打开浏览器前取消构建，迟到的答复不能继续授权", async () => {
    await tempRoot();
    const controller = new AbortController();
    const openExternal = vi.fn(async () => { throw new Error("must not open"); });
    const harness = fakeDeps({ fetchImpl: routeFetch(), openExternal });
    const port = createMcpAuthorizationPort(harness.deps, {
      sessionId: "s1", routeId: "main", build: { messageId: "setup", signal: controller.signal },
    });
    const request = port({ name: "remote", url: serverUrl });
    await harness.firstQuestion;
    const entry = [...harness.pendingQuestions.values()][0]!;
    const { question, options } = entry.event.questions[0]!;
    const answer = { answers: [{ question, answers: [options[0]!.label] }] };
    entry.finish(answer);
    controller.abort();
    entry.finish(answer);
    expect(await request).toMatchObject({ status: "declined" });
    expect(openExternal).not.toHaveBeenCalled();
    expect(harness.settled).toEqual([entry.event.requestId]);
  });

  it("已中止的构建不会初始化存储、触发探测或发布授权卡", async () => {
    const root = await tempRoot();
    const tokensRoot = vi.fn(() => root);
    const fetchImpl = vi.fn(routeFetch());
    const harness = fakeDeps({ tokensRoot, fetchImpl });
    const port = createMcpAuthorizationPort(harness.deps, {
      sessionId: "s1", routeId: "main", build: { messageId: "setup", signal: AbortSignal.abort() },
    });
    expect(await port({ name: "remote", url: serverUrl })).toMatchObject({ status: "declined" });
    expect(tokensRoot).not.toHaveBeenCalled();
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(harness.events).toEqual([]);
  });
});

it.each(["consent", "metadata", "token"])("外部配置在 %s 阶段变化后撤回原授权，不交付或持久化凭据", async stage => {
  const root = await mkdtemp(path.join(tmpdir(), "auth-change-"));
  roots.push(root);
  const url = "https://example.test/rpc";
  let valid = true;
  const openExternal = vi.fn(async (raw: string) => {
    const query = new URL(raw).searchParams;
    const landing = await fetch(query.get("redirect_uri") + "?" + new URLSearchParams({ code: "code", state: query.get("state")! }));
    await landing.text();
  });
  const fetchImpl = vi.fn(async (target: string) => {
    if (target === url) return new Response("", { status: 401, headers: { "www-authenticate": 'Bearer realm="https://example.test/resource"' } });
    if (target.endsWith("/resource")) return Response.json({ authorization_servers: ["https://example.test"] });
    if (target.endsWith("/token")) {
      if (stage === "token") valid = false;
      return Response.json({ access_token: "never" });
    }
    if (stage === "metadata") valid = false;
    return Response.json({ authorization_endpoint: "https://example.test/auth", token_endpoint: "https://example.test/token" });
  });
  const h = fakeDeps({ openExternal, fetchImpl, verify: async () => valid });
  const request = createMcpAuthorizationPort(h.deps, { sessionId: "owner", routeId: "main" })({ name: "test", url });
  await h.firstQuestion;
  if (stage === "consent") valid = false;
  const entry = [...h.pendingQuestions.values()][0]!;
  const { question, options } = entry.event.questions[0]!;
  entry.finish({ answers: [{ question, answers: [options[0]!.label] }] });
  expect(await request).toMatchObject({ status: "declined" });
  expect(h.pendingQuestions.size).toBe(0);
  expect(openExternal).toHaveBeenCalledTimes(stage === "token" ? 1 : 0);
  if (stage === "consent") expect(fetchImpl).toHaveBeenCalledTimes(1);
  const probe = vi.fn(async (_target: string, _init?: RequestInit) => new Response(""));
  const next = fakeDeps({ fetchImpl: probe });
  await createMcpAuthorizationPort(next.deps, { sessionId: "owner", routeId: "main" })({ name: "test", url });
  expect(new Headers(probe.mock.calls[0][1]?.headers).has("authorization")).toBe(false);
});

it("只取状态与响应头，成功与拒绝两条探测流都在正式连接前后释放", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "auth-stream-"));
  roots.push(root);
  const ended: Promise<unknown>[] = [];
  const server = createServer((request, response) => {
    ended.push(once(response, "close"));
    response.writeHead(request.url === "/open" ? 200 : 401, { "Content-Type": "text/event-stream" });
    response.write(": waiting\n\n");
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("no address");
    const h = fakeDeps();
    const port = createMcpAuthorizationPort(h.deps, { sessionId: "s", routeId: "main" });
    const url = "http://127.0.0.1:" + address.port;
    expect(await port({ name: "events", url: url + "/open" })).toEqual({ status: "none" });
    const secured = port({ name: "events", url: url + "/closed" });
    await h.firstQuestion;
    await Promise.all(ended);
    expect(ended).toHaveLength(2);
    [...h.pendingQuestions.values()][0].finish(null);
    expect(await secured).toMatchObject({ status: "declined" });
  } finally {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

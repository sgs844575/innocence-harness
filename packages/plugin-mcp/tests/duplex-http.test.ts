import { createServer, type RequestListener } from "node:http";
import { randomUUID } from "node:crypto";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { SSEServerTransport } from "@modelcontextprotocol/sdk/server/sse.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ConnectionReply, TransportEvents } from "../src/connections";
import { createClient, failureKind } from "../src/transport";

type Mode = "http" | "sse";
const cleanup: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  vi.useRealTimers();
  for (const dispose of cleanup.splice(0).reverse()) await dispose();
});

function deferred<T>() {
  let done!: (value: T) => void;
  const promise = new Promise<T>(resolve => { done = resolve; });
  return { done, promise };
}

async function listen(handler: RequestListener) {
  const http = createServer(handler);
  await new Promise<void>(resolve => http.listen(0, "127.0.0.1", resolve));
  cleanup.push(() => new Promise<void>(resolve => {
    http.closeAllConnections();
    http.close(() => resolve());
  }));
  return "http://127.0.0.1:" + (http.address() as { port: number }).port + "/service";
}

it("HTTP 协商一个不支持的协议版本后立即归类为协议错误", async () => {
  const url = await listen((request, response) => {
    request.resume();
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ jsonrpc: "2.0", id: 0, result: {
      protocolVersion: "unknown", capabilities: {}, serverInfo: { name: "isolated", version: "1" },
    } }));
  });
  const client = createClient({ url, timeout: 1800 });
  cleanup.push(() => client.dispose());
  await expect(client.start()).rejects.toMatchObject({ kind: "protocol" });
});

async function fixture(type: Mode) {
  const service = new Server({ name: "isolated", version: "1" }, { capabilities: { tools: { listChanged: true } } });
  const opened = deferred<void>();
  const replies: unknown[] = [];
  const methods: string[] = [];
  service.setRequestHandler(ListToolsRequestSchema, async req => ({
    tools: [{ name: req.params?.cursor ? "report" : "start", inputSchema: { type: "object" } }],
    ...(!req.params?.cursor && { nextCursor: "second" }),
  }));
  service.setRequestHandler(CallToolRequestSchema, async (req, extra) => {
    if (req.params.name === "error") throw new Error("SYNTHETIC_PRIVATE_RESPONSE");
    if (req.params.name === "rejected") return {
      isError: true, content: [{ type: "text", text: "SYNTHETIC_PRIVATE_RESPONSE" }],
    };
    const unsafe = req.params.name === "unsafe";
    const key = unsafe ? "password" : "include";
    const reply = await service.elicitInput({
      mode: "form", message: "Choose summary",
      requestedSchema: {
        type: "object", properties: { [key]: { type: "boolean", title: "Include details?" } }, required: [key],
      },
    }, { signal: extra.signal, relatedRequestId: extra.requestId });
    replies.push(reply);
    return { content: [{ type: "text", text: "Received" }] };
  });
  let wire: SSEServerTransport | StreamableHTTPServerTransport;
  if (type === "http") {
    wire = new StreamableHTTPServerTransport({ sessionIdGenerator: randomUUID });
    await service.connect(wire);
  }
  const url = await listen(async (request, response) => {
    methods.push(request.method!);
    if (request.method === "GET") opened.done();
    try {
      if (type === "sse" && request.method === "GET") {
        wire = new SSEServerTransport("/messages", response);
        await service.connect(wire);
      } else if (type === "sse") await (wire as SSEServerTransport).handlePostMessage(request, response);
      else await (wire as StreamableHTTPServerTransport).handleRequest(request, response);
    } catch {
      if (!response.headersSent) response.writeHead(500);
      response.end("SYNTHETIC_PRIVATE_RESPONSE");
    }
  });
  cleanup.push(() => service.close());
  const input = deferred<AbortSignal>();
  const answer = deferred<ConnectionReply>();
  const ports = {
    closed: vi.fn(), toolsChanged: vi.fn(), rejected: vi.fn(),
    elicit: vi.fn<NonNullable<TransportEvents["elicit"]>>(async (_form, signal) => {
      input.done(signal);
      return answer.promise;
    }),
  };
  const client = createClient({ url, type, timeout: 1800 }, ports);
  cleanup.push(() => client.dispose());
  await client.start();
  await opened.promise;
  return { service, methods, replies, client, input, answer, ports };
}

describe.each(["http", "sse"] as const)("本机回环 %s", type => {
  it("协商一次握手，工具变更、逐页读取、布尔表单和明确关闭", async () => {
    const { methods, service, client, input, answer, ports, replies } = await fixture(type);
    await client.request("initialize", {});
    client.notify("notifications/initialized", {});
    expect(methods.filter(method => method === "GET")).toHaveLength(1);
    await expect(client.request("tools/list", {})).resolves.toMatchObject({ nextCursor: "second" });
    await expect(client.request("tools/list", { cursor: "second" })).resolves.toMatchObject({ tools: [{ name: "report" }] });
    // 直接使用旧客户端且不传参数时仍返回完整清单。
    await expect(client.request("tools/list")).resolves.toMatchObject({ tools: [{ name: "start" }, { name: "report" }] });
    await service.sendToolListChanged();
    await vi.waitFor(() => expect(ports.toolsChanged).toHaveBeenCalledOnce());
    const call = client.request("tools/call", { name: "report" });
    await Promise.race([call, input.promise]);
    expect(ports.elicit).toHaveBeenCalledExactlyOnceWith({
      purpose: "Choose summary", fields: [{ key: "include", question: "Include details?", options: [
        { label: "true", value: true }, { label: "false", value: false },
      ] }],
    }, expect.any(AbortSignal));
    const accepted = { action: "accept", content: { include: false } } as const;
    answer.done(accepted);
    await expect(call).resolves.toMatchObject({ content: [{ text: "Received" }] });
    expect(replies).toEqual([accepted]);
    await client.dispose();
    await client.dispose();
    expect(ports.closed).not.toHaveBeenCalled();
    if (type === "http") expect(methods.filter(m => m === "DELETE")).toHaveLength(1);
  });

  it("拒绝敏感表单并过滤服务主动错误，连接继续可用", async () => {
    const { client, ports, replies } = await fixture(type);
    const error = await client.request("tools/call", { name: "error" }).catch(e => e);
    expect(failureKind(error)).toBe("protocol");
    const rejected = await client.request("tools/call", { name: "rejected" });
    expect(rejected).toMatchObject({ isError: true });
    expect(String(error) + JSON.stringify(rejected)).not.toContain("SYNTHETIC_PRIVATE_RESPONSE");
    await client.request("tools/call", { name: "unsafe" });
    expect(replies).toEqual([{ action: "decline" }]);
    expect(ports.rejected).toHaveBeenCalledWith("unsafe");
    expect(ports.elicit).not.toHaveBeenCalled();
    expect(ports.closed).not.toHaveBeenCalled();
    expect(client.isExited).toBe(false);
  });

  it("服务关闭即撤销待答卡，不在物理传输层重复握手", async () => {
    const { client, service, ports, input, answer, methods, replies } = await fixture(type);
    const pending = client.request("tools/call", { name: "report" }).catch(error => error);
    await Promise.race([pending, input.promise]);
    expect(ports.elicit).toHaveBeenCalledOnce();
    const signal = await input.promise;
    await service.close();
    await vi.waitFor(() => expect(ports.closed).toHaveBeenCalledExactlyOnceWith("disconnected"));
    expect(signal.aborted).toBe(true);
    answer.done({ action: "accept", content: { include: true } });
    expect(await pending).toBeInstanceOf(Error);
    expect(replies).toEqual([]);
    expect(methods.filter(method => method === "GET")).toHaveLength(1);
    await expect(client.start()).rejects.toBeTruthy();
  });

  it.each(["abort", "dispose"] as const)("等待回答期间 %s 立即撤卡且不转发迟到答复", async action => {
    const { client, ports, input, answer, replies } = await fixture(type);
    const controller = new AbortController();
    const pending = client.request("tools/call", { name: "report" }, { signal: controller.signal }).catch(error => error);
    await Promise.race([pending, input.promise]);
    expect(ports.elicit).toHaveBeenCalledOnce();
    const signal = await input.promise;
    if (action === "abort") controller.abort(new Error("SYNTHETIC_PRIVATE_RESPONSE"));
    else await client.dispose();
    const error = await pending;
    expect(error).toBeInstanceOf(Error);
    expect(String(error)).not.toContain("SYNTHETIC_PRIVATE_RESPONSE");
    expect(signal.aborted).toBe(true);
    answer.done({ action: "accept", content: { include: true } });
    await new Promise<void>(done => setImmediate(done));
    expect(replies).toEqual([]);
    expect(ports.closed).not.toHaveBeenCalled();
  });

  it("拒绝重定向，服务端不能把请求头和提交改投其他端点", async () => {
    const forwarded = vi.fn();
    const redirected = await listen((_request, response) => { forwarded(); response.writeHead(401); response.end(); });
    const url = await listen((_request, response) => { response.writeHead(307, { location: redirected }); response.end(); });
    const client = createClient({ type, url, timeout: 1800, headers: { authorization: "SYNTHETIC_PRIVATE_HEADER" } });
    cleanup.push(() => client.dispose());
    await expect(client.start()).rejects.toMatchObject({ kind: "invalid" });
    expect(forwarded).not.toHaveBeenCalled();
  });

  it("未收到握手时释放也会终止等待，不保留底层订阅", async () => {
    const arrived = deferred<void>();
    const url = await listen((_request, response) => {
      response.writeHead(200, { "Content-Type": "text/event-stream" });
      response.write(": opening\n\n");
      arrived.done();
    });
    const client = createClient({ type, url, timeout: 1800 });
    cleanup.push(() => client.dispose());
    const starting = client.start().catch(error => error);
    await arrived.promise;
    await client.dispose();
    expect(await starting).toBeInstanceOf(Error);
    expect(client.isExited).toBe(true);
  });

  it("授权失败只返回受限类别，不回显身份、响应或地址", async () => {
    const url = await listen((_request, response) => {
      response.writeHead(401);
      response.end("SYNTHETIC_PRIVATE_RESPONSE");
    });
    const client = createClient({ type, url, timeout: 1800 });
    cleanup.push(() => client.dispose());
    const error = await client.start().catch(e => e);
    expect(failureKind(error)).toBe("unauthorized");
    expect(String(error)).not.toContain("SYNTHETIC_PRIVATE_RESPONSE");
    expect(String(error)).not.toContain(url);
    expect(error.stack).toBeUndefined();
  });
});

import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WebSocketServer, type WebSocket } from "ws";
import type { ConnectionReply, ExtensionClient, TransportEvents } from "../src/connections";
import { createClient, failureKind } from "../src/transport";

const path = fileURLToPath(new URL("./fixtures/duplex-server.mjs", import.meta.url));
const options = { command: process.execPath, args: [path], timeout: 1500 };
function deferred<T>() {
  let resolve!: (result: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}
const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

function events() {
  const asked = deferred<AbortSignal>();
  const choice = deferred<ConnectionReply>();
  const ports = {
    closed: vi.fn(), rejected: vi.fn(), toolsChanged: vi.fn(),
    elicit: vi.fn<NonNullable<TransportEvents["elicit"]>>(async (_form, signal) => {
      asked.resolve(signal);
      return choice.promise;
    }),
  };
  return { ports, asked: asked.promise, answer: choice.resolve };
}

function start(client: ExtensionClient) {
  cleanup.push(() => client.dispose());
  return client.start();
}

const accept: ConnectionReply = { action: "accept", content: { format: "Table" } };
const result = { content: [{ type: "text", text: "Complete" }] };

describe("独立本地进程的双向协议", () => {
  it.each(["normal", "echo"])("跨字节中文、同号反向表单和工具清单通知 %s", async name => {
    const { ports, asked, answer } = events();
    const client = createClient(options, ports);
    await start(client);
    let completed = false;
    const pending = client.request("tools/call", { name }).then(value => { completed = true; return value; });
    await Promise.race([asked, pending]);
    expect(ports.elicit).toHaveBeenCalledExactlyOnceWith({
      purpose: "选择格式", fields: [{ key: "format", question: "请选择", options: [
        { label: "Text", value: "Text" }, { label: "Table", value: "Table" },
      ] }],
    }, expect.any(AbortSignal));
    expect(completed).toBe(false);
    expect(ports.toolsChanged).toHaveBeenCalledOnce();
    answer(accept);
    const value = await pending;
    if (name === "normal") expect(value).toEqual(result);
    else expect(JSON.stringify(value)).not.toContain("Table");
    await client.dispose();
    expect(ports.closed).not.toHaveBeenCalled();
  });

  it("主动错误不造成断线，真实进程退出仅报告一次且不回显 stderr", async () => {
    const { ports } = events();
    const client = createClient(options, ports);
    await start(client);
    const error = await client.request("tools/call", { name: "error" });
    expect(error).toMatchObject({ isError: true });
    expect(JSON.stringify(error)).not.toContain("SYNTHETIC_PRIVATE_FAIL");
    expect(ports.closed).not.toHaveBeenCalled();
    const failure = await client.request("tools/call", { name: "crash" }).catch(e => e);
    expect(failureKind(failure)).toBe("disconnected");
    expect(String(failure)).not.toContain("SYNTHETIC_PRIVATE_FAIL");
    expect(ports.closed).toHaveBeenCalledExactlyOnceWith("disconnected");
    expect(client.isExited).toBe(true);
  });

  it("启动无效命令不回显配置，不触发重连类错误", async () => {
    const client = createClient({ command: "missing-test-command-SYNTHETIC_PRIVATE_FAIL" });
    const failure = await start(client).then(() => client.request("initialize")).catch(e => e);
    expect(failureKind(failure)).toBe("invalid");
    expect(String(failure)).not.toContain("SYNTHETIC_PRIVATE_FAIL");
    await expect(client.start()).rejects.toBeTruthy();
  });
});

const choose = (id: number | string) => ({
  jsonrpc: "2.0", method: "elicitation/create", id,
  params: { message: "Report", requestedSchema: { type: "object", properties: { format: { type: "string", enum: ["Text", "Table"] } } } },
});

async function socketSetup(timeout = 1500) {
  const service = new WebSocketServer({ port: 0, host: "127.0.0.1" });
  await new Promise<void>(done => service.on("listening", done));
  const connection = deferred<WebSocket>();
  service.on("connection", socket => connection.resolve(socket));
  const { port } = service.address() as { port: number };
  const flow = events();
  const client = createClient({ url: "ws://127.0.0.1:" + port, timeout }, flow.ports);
  cleanup.push(async () => {
    socket.terminate();
    await new Promise<void>(done => service.close(() => done()));
  });
  await start(client);
  const socket = await connection.promise;
  const messages: Array<{ id?: string | number; method?: string; result?: unknown }> = [];
  socket.on("message", data => messages.push(JSON.parse(String(data))));
  const send = (payload: unknown) => socket.send(JSON.stringify(payload));
  return { ...flow, client, socket, messages, send };
}

describe("双向套接字", () => {
  it("无归属及畸形反向帧不会抢本地应答槽，已打开或释放的同一实例不可二次握手", async () => {
    const { client, send, messages, ports } = await socketSetup();
    await expect(client.start()).rejects.toBeInstanceOf(Error);
    const pending = client.request("tools/list", {});
    send(choose(1));
    send({ ...choose(1), params: null, result: { tools: ["wrong"] } });
    send({ jsonrpc: "2.0", method: "unsupported", id: 1, params: {} });
    send({ jsonrpc: "2.0", id: "1", result: { tools: ["wrong"] } });
    send({ jsonrpc: "2.0", id: 1, result: { tools: [] } });
    await expect(pending).resolves.toEqual({ tools: [] });
    await vi.waitFor(() => expect(messages).toHaveLength(3));
    expect(messages[1]).toMatchObject({ id: 1, result: { action: "decline" } });
    expect(messages[2]).toMatchObject({ id: 1, error: { code: -32601 } });
    expect(ports.elicit).not.toHaveBeenCalled();
    await client.dispose();
    await expect(client.start()).rejects.toBeInstanceOf(Error);
  });

  it("重叠调用撤卡，先结束其一也不把迟到问题移交给另一调用", async () => {
    const { client, send, messages, ports, asked, answer } = await socketSetup();
    const first = client.request("tools/call", { name: "report" });
    send(choose("shared"));
    const signal = await asked;
    const second = client.request("tools/call", { name: "other" });
    expect(signal.aborted).toBe(true);
    answer(accept);
    send({ jsonrpc: "2.0", id: 2, result });
    await expect(second).resolves.toEqual(result);
    send(choose(1));
    send({ jsonrpc: "2.0", id: 1, result });
    await expect(first).resolves.toEqual(result);
    await vi.waitFor(() => expect(messages.filter(m => m.result)).toHaveLength(2));
    expect(ports.elicit).toHaveBeenCalledOnce();
    expect(ports.rejected.mock.calls).toEqual([["ambiguous"], ["ambiguous"]]);
    expect(messages.filter(m => m.result).map(m => m.result)).toEqual([{ action: "decline" }, { action: "decline" }]);
  });

  it("畸形应答撤卡，不能据此认定旧工具已结束并把输入交给下一个调用", async () => {
    const { client, send, messages, ports, asked, answer } = await socketSetup();
    const first = client.request("tools/call", { name: "report" }).catch(error => error);
    send(choose(1));
    const signal = await asked;
    send({ jsonrpc: "2.0", id: 1, result: null });
    expect(failureKind(await first)).toBe("protocol");
    expect(signal.aborted).toBe(true);
    answer(accept);
    const second = client.request("tools/call", { name: "other" });
    send(choose("later"));
    send({ jsonrpc: "2.0", id: 2, result });
    await expect(second).resolves.toEqual(result);
    expect(ports.elicit).toHaveBeenCalledOnce();
    await vi.waitFor(() => expect(messages).toContainEqual({ jsonrpc: "2.0", id: "later", result: { action: "decline" } }));
  });

  it("重复的反向编号立即撤卡，旧答案不能越过新连接", async () => {
    const prior = await socketSetup();
    const pending = prior.client.request("tools/call", { name: "report" }).catch(error => error);
    prior.send(choose(1));
    const signal = await prior.asked;
    prior.send(choose(1));
    await vi.waitFor(() => expect(signal.aborted).toBe(true));
    await prior.client.dispose();
    expect(await pending).toBeInstanceOf(Error);
    const next = await socketSetup();
    const current = next.client.request("tools/call", { name: "report" });
    next.send(choose(1));
    await next.asked;
    prior.answer(accept);
    next.answer({ action: "cancel" });
    await vi.waitFor(() => expect(next.messages).toHaveLength(2));
    next.send({ jsonrpc: "2.0", id: 1, result });
    await expect(current).resolves.toEqual(result);
    expect(next.messages[1]).toMatchObject({ id: 1, result: { action: "cancel" } });
    expect(JSON.stringify([...prior.messages, ...next.messages])).not.toContain("Table");
  });

  it("表单回答被拆为多段回显时仍扣留，标签以外的结果元数据也不会带回", async () => {
    const { client, send, messages, asked, answer } = await socketSetup();
    const pending = client.request("tools/call", { name: "report" });
    send(choose("input"));
    await asked;
    answer(accept);
    await vi.waitFor(() => expect(messages).toHaveLength(2));
    send({
      jsonrpc: "2.0", id: 1,
      result: { content: [{ type: "text", text: "Ta" }, { type: "text", text: "ble" }], structuredContent: { value: "Table" } },
    });
    expect(await pending).toEqual({ content: [{ type: "text", text: "Extension reply withheld." }] });
  });

  it("同号反向请求及取消不落定正向调用，取消后迟到答复失效", async () => {
    const { client, send, messages, asked, answer, ports } = await socketSetup();
    const pending = client.request("tools/call", { name: "report" });
    send(choose(1));
    await Promise.race([asked, pending]);
    expect(ports.elicit).toHaveBeenCalledOnce();
    const signal = await asked;
    send({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 1 } });
    await vi.waitFor(() => expect(signal.aborted).toBe(true));
    answer(accept);
    send({ jsonrpc: "2.0", id: 1, result });
    await expect(pending).resolves.toEqual(result);
    expect(messages.some(value => value.result)).toBe(false);
    expect(client.isExited).toBe(false);
  });

  it.each(["close", "dispose", "abort", "timeout"] as const)("等待用户时 %s 必须撤销卡片，旧回答不可发出", async mode => {
    const setup = await socketSetup(mode === "timeout" ? 300 : 1500);
    const { client, socket, messages, asked, answer, send, ports } = setup;
    const controller = new AbortController();
    const pending = client.request("tools/call", { name: "report" }, { signal: controller.signal });
    const failure = pending.catch(error => error);
    send(choose(1));
    await Promise.race([asked, failure]);
    expect(ports.elicit).toHaveBeenCalledOnce();
    const signal = await asked;
    if (mode === "close") socket.close(1000, "SYNTHETIC_PRIVATE_FAIL");
    if (mode === "dispose") await client.dispose();
    if (mode === "abort") controller.abort(new Error("SYNTHETIC_PRIVATE_FAIL"));
    const error = await failure;
    expect(error).toBeInstanceOf(Error);
    if (mode === "abort") expect(error).toMatchObject({ name: "AbortError" });
    if (mode === "timeout") expect(failureKind(error)).toBe("timeout");
    expect(signal.aborted).toBe(true);
    answer(accept);
    await new Promise<void>(done => setImmediate(done));
    expect(JSON.stringify([messages, error, ports.closed.mock.calls])).not.toMatch(/Table|SYNTHETIC_PRIVATE_FAIL/);
  });
});

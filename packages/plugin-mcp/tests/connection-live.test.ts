import { expect, it, vi } from "vitest";
import { fileURLToPath } from "node:url";
import { WebSocketServer, type WebSocket } from "ws";
import { kernels, toolContext } from "./connection-fixture";
import { StdioJsonRpcClient, type ConnectionReply } from "../src";

it("本地进程只启动一次，退订不影响另一会话，最后释放时确实退出", async () => {
  const processPath = fileURLToPath(new URL("./fixtures/echo-server.mjs", import.meta.url));
  const options = { servers: { sample: { type: "stdio" as const, command: process.execPath, args: [processPath] } } };
  const start = vi.spyOn(StdioJsonRpcClient.prototype, "start");
  const env = kernels();
  try {
    const [a, b] = await Promise.all([env.mount({ options }), env.mount({ member: "b", options })]);
    expect(start).toHaveBeenCalledOnce();
    expect(a.state()).toMatchObject({ state: "on", users: 2 });
    const client = start.mock.contexts[0];
    if (!(client instanceof StdioJsonRpcClient)) throw new Error("Expected a live process client.");
    await a.release();
    expect(client.isExited).toBe(false);
    const response = await b.get()!.execute({ text: "ready" }, toolContext("b"));
    expect(response.content).toBe("echo: ready");
    await b.release();
    expect(client.isExited).toBe(true);
  } finally {
    await env.drain();
    start.mockRestore();
  }
});

it("本机回环在共享连接上把同号的反向选择定位到唯一发起工具，并按通知重读清单", async () => {
  const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await new Promise<void>((resolve) => server.on("listening", resolve));
  const sockets: WebSocket[] = [];
  let changed = false;
  let reply: ConnectionReply | undefined;
  server.on("connection", (socket) => {
    sockets.push(socket);
    const send = (payload: object) => socket.send(JSON.stringify({ jsonrpc: "2.0", ...payload }));
    socket.on("message", (data: unknown) => {
      const { id, method, result } = JSON.parse(String(data));
      if (method === "initialize") send({ id, result: {
        protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "test", version: "1" },
      } });
      if (method === "tools/list") send({ id, result: {
        tools: (changed ? ["echo", "other"] : ["echo"]).map((name) => ({ name, inputSchema: { type: "object" } })),
      } });
      if (method === "tools/call") send({ id, method: "elicitation/create", params: {
        message: "Pick a format", requestedSchema: {
          type: "object", properties: { format: { type: "string", title: "Format", enum: ["Text", "Table"] } },
        },
      } });
      if (!method && result) {
        reply = result;
        send({ id, result: { content: [{ type: "text", text: "Choice Table" }] } });
        changed = true;
        send({ method: "notifications/tools/list_changed" });
      }
    });
  });
  const options = { servers: { sample: { type: "ws" as const, url: `ws://127.0.0.1:${server.address().port}` } } };
  const actual = vi.fn(async (): Promise<ConnectionReply> => ({ action: "accept", content: { format: "Table" } }));
  const other = vi.fn(async (): Promise<ConnectionReply> => ({ action: "decline" }));
  const env = kernels();
  try {
    const a = await env.mount({ options, elicit: actual });
    const b = await env.mount({ member: "b", options, elicit: other });
    expect(sockets).toHaveLength(1);
    const call = toolContext("a");
    const result = await a.get()!.execute({}, call);
    expect(result.content).not.toContain("Table");
    expect(actual).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ purpose: "Pick a format" }), call.scope, expect.any(AbortSignal));
    expect(other).not.toHaveBeenCalled();
    expect(reply).toEqual({ action: "accept", content: { format: "Table" } });
    await b.when((value) => value.tools === 2);
    expect(a.get("mcp__sample__other")).toBeDefined();
    expect(b.get("mcp__sample__other")).toBeDefined();
    expect(JSON.stringify(a.updates)).not.toMatch(/format|Table/);
  } finally {
    await env.drain();
    for (const socket of sockets) socket.terminate();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

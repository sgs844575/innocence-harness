import { beforeEach, expect, it, vi } from "vitest";
import { connectionChannels as channels } from "../../shared/extensionConnectionsIpc";
import { registerConnectionIpc } from "./ipc";
import { createConnectionHost } from "./host";

const handlers = vi.hoisted(() => new Map<string, (...args: unknown[]) => unknown>());
vi.mock("electron", () => ({ ipcMain: { handle: (name: string, callback: (...args: unknown[]) => unknown) =>
  handlers.set(name, callback) } }));
const owner = { mainFrame: {}, isDestroyed: () => false };
const event = { sender: owner, senderFrame: owner.mainFrame };
const ref = { sessionId: "s", createdAt: 5 };
const target = { ...ref, connectionId: "link" };
const request = { ...target, version: 2 };
const list = vi.fn(), retry = vi.fn(), workspace = vi.fn(), roots = vi.fn();
beforeEach(() => {
  vi.resetAllMocks();
  registerConnectionIpc(() => owner as never, () => ({ list, retry, workspace }), roots);
});

it("只接受主窗口当前主文档的请求", async () => {
  for (const source of [{}, { ...event, sender: { ...owner } }, { ...event, senderFrame: {} }]) {
    expect(() => handlers.get(channels.listConnections)!(source, ref)).toThrow();
    for (const key of [channels.retryConnection, channels.connectionWorkspace])
      await expect(handlers.get(key)!(source, request)).rejects.toThrow();
  }
  for (const port of [list, retry, workspace]) expect(port).not.toHaveBeenCalled();
});

it("只传已核实的身份和版本，拒绝夹带配置、回答和路径", async () => {
  const reader = handlers.get(channels.listConnections)!;
  const submit = handlers.get(channels.retryConnection)!;
  const root = handlers.get(channels.connectionWorkspace)!;
  for (const value of [undefined, [], {}, { ...ref, createdAt: -1 }, { ...ref, sessionId: "../path" }, { ...ref, extra: true }]) {
    expect(() => reader(event, value)).toThrow();
  }
  expect(() => reader(event, ref, request)).toThrow();
  expect(list).not.toHaveBeenCalled();
  for (const value of [undefined, null, {}, ref, target, { ...request, version: Infinity }, { ...request, headers: {} },
    { ...request, connectionId: "" }, { ...request, answers: [] }]) expect(await submit(event, value)).toEqual({ ok: false });
  expect(retry).not.toHaveBeenCalled();
  expect(await root(event, { ...target, workspaceRoot: process.cwd() })).toBeNull();
  expect(workspace).not.toHaveBeenCalled();
  reader(event, "s", ref);
  expect(list).toHaveBeenCalledExactlyOnceWith("s", ref);
  list.mockImplementation(() => { throw new Error("sensitive"); });
  expect(() => reader(event, ref)).toThrow("Connections unavailable");
});

it("工作区必须仍在受管列表中，异步解析完成后复核订阅与列表", async () => {
  const read = () => handlers.get(channels.connectionWorkspace)!(event, target);
  workspace.mockReturnValue(process.cwd());
  roots.mockReturnValue([]);
  expect(await read()).toBeNull();
  roots.mockReturnValueOnce([process.cwd()]);
  expect(await read()).toBeNull();
  roots.mockReturnValue([process.cwd()]);
  workspace.mockReturnValueOnce(process.cwd()).mockReturnValueOnce(null);
  expect(await read()).toBeNull();
  expect(await read()).toBe(process.cwd());
});

it("核对配置期间窗口变更不能触发旧重试", async () => {
  let visible = true;
  const host = createConnectionHost({
    session: id => ({ id, createdAt: ref.createdAt, title: "chat" }), changed: vi.fn(), pending: () => [],
    interaction: { authorize: vi.fn(), elicit: vi.fn() },
  });
  const create = host.factory({ ...ref, routeId: "main", workspaceRoot: process.cwd(), permission: "ask" });
  const scope = create({ key: "base", describe: () => ({
    source: "user", identity: "local", current: async () => { visible = false; return true; },
  }) });
  const link = scope.bind("notes", "http", { retry, invalidate: vi.fn() });
  link.publish({ state: "backoff", reason: "disconnected", users: 1, attempts: 1, canRetry: true });
  registerConnectionIpc(() => visible ? owner as never : undefined, () => host, roots);
  const { connectionId, version } = host.list(ref).rows[0];
  expect(await handlers.get(channels.retryConnection)!(event, { ...ref, connectionId, version })).toEqual({ ok: false });
  expect(retry).not.toHaveBeenCalled();
  await host.dispose();
});

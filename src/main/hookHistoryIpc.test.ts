import { randomUUID } from "node:crypto";
import { beforeEach, expect, it, vi } from "vitest";
import { IPC } from "../shared/ipc";
import { registerHookHistoryIpc } from "./hookHistoryIpc";

const handlers = vi.hoisted(() => new Map<string, (...args: unknown[]) => unknown>());
vi.mock("electron", () => ({ ipcMain: { handle: (key: string, action: (...args: unknown[]) => unknown) =>
  handlers.set(key, action) } }));
const owner = { mainFrame: {}, isDestroyed: () => false };
const event = { sender: owner, senderFrame: owner.mainFrame };
const ref = { sessionId: "test", createdAt: 123 };
const request = { ...ref, tokens: [randomUUID()] };
const host = { read: vi.fn(), clear: vi.fn() };
beforeEach(() => {
  vi.resetAllMocks();
  registerHookHistoryIpc(() => owner as never, () => host);
});

it("仅主文档可查看和清理，失效窗口和子帧不得修改", () => {
  for (const channel of [IPC.readHookHistory, IPC.clearHookHistory]) {
    for (const bad of [{}, { ...event, sender: { ...owner } }, { ...event, senderFrame: {} }])
      expect(() => handlers.get(channel)!(bad, channel === IPC.readHookHistory ? ref : request)).toThrow();
  }
  expect(host.read).not.toHaveBeenCalled();
  expect(host.clear).not.toHaveBeenCalled();
});

it("只接受选择会话的标识和对应的清理列表，拒绝额外动作或无边界查询", () => {
  const read = handlers.get(IPC.readHookHistory)!;
  const clear = handlers.get(IPC.clearHookHistory)!;
  for (const input of [undefined, [], {}, "", " ../root", { ...ref, createdAt: -1 }, request])
    expect(() => read(event, input)).toThrow();
  for (const input of [null, {}, [], ref, { ...request, all: true }, { ...ref, tokens: [] },
    { ...ref, tokens: ["42"] }, { ...ref, tokens: Array(101).fill(request.tokens[0]) },
    { ...ref, tokens: [request.tokens[0], request.tokens[0]] }])
    expect(() => clear(event, input)).toThrow();
  expect(host.read).not.toHaveBeenCalled();
  expect(host.clear).not.toHaveBeenCalled();
  expect(() => read(event, ref, "unknown")).toThrow();
  expect(() => clear(event, request, { ...ref, createdAt: -1 })).toThrow();
  for (const input of [null, "test", ref]) read(event, input);
  read(event, ref, ref);
  expect(host.read.mock.calls).toEqual([[null, undefined], ["test", undefined], [ref, undefined], [ref, ref]]);
  clear(event, request, ref);
  expect(host.clear).toHaveBeenCalledExactlyOnceWith(request, ref);
});

it("底层异常不连带命令、私密路径和栈进入桥响应", () => {
  host.clear.mockImplementation(() => { throw new Error("private config path"); });
  expect(() => handlers.get(IPC.clearHookHistory)!(event, request)).toThrow(/^History unavailable$/);
});

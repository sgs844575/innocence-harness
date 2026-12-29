import { EventEmitter } from "node:events";
import { beforeEach, expect, it, vi } from "vitest";
import type { WebContents } from "electron";
import { IPC } from "../shared/ipc";
import { registerTurnReviewIpc } from "./turnRestoreHostIpc";

const handlers = vi.hoisted(() => new Map<string, (event: unknown, request: unknown) => unknown>());
vi.mock("electron", () => ({
  ipcMain: { handle: (channel: string, handler: (event: unknown, request: unknown) => unknown) => handlers.set(channel, handler) },
}));

function windowContents(id: number) {
  return Object.assign(new EventEmitter(), { id, mainFrame: {}, isDestroyed: () => false }) as unknown as WebContents;
}
const host = { query: vi.fn(), command: vi.fn(), discard: vi.fn(), busy: vi.fn(), dispose: vi.fn() };
const sender = windowContents(123);
const event = { sender, senderFrame: sender.mainFrame };
const query = { sessionId: "s", messageId: "m" };

beforeEach(() => {
  vi.clearAllMocks();
  handlers.clear();
  registerTurnReviewIpc(() => sender, () => host);
});

it("主窗口以外的页面和子框架均不能查看、申请或批准还原", () => {
  for (const channel of [IPC.turnReview, IPC.turnReviewCommand]) {
    const invoke = handlers.get(channel)!;
    const other = windowContents(124);
    expect(() => invoke({ sender: other, senderFrame: other.mainFrame }, query)).toThrow();
    expect(() => invoke({ sender, senderFrame: {} }, query)).toThrow();
    expect(() => invoke({ sender, senderFrame: null }, query)).toThrow();
  }
  expect(host.query).not.toHaveBeenCalled();
  expect(host.command).not.toHaveBeenCalled();
});

it("窗口身份不能由请求覆盖，重新载入、进程终止和窗口销毁均撤销旧票据", () => {
  const approve = { ...query, action: "answer", ticket: "request", owner: 124, approve: true };
  handlers.get(IPC.turnReview)!(event, query);
  handlers.get(IPC.turnReviewCommand)!(event, approve);
  expect(host.query).toHaveBeenCalledWith(query);
  expect(host.command).toHaveBeenCalledExactlyOnceWith(123, approve);
  expect(sender.listenerCount("did-start-navigation")).toBe(1);
  const events: EventEmitter = sender;
  for (const name of ["did-start-navigation", "render-process-gone", "destroyed"]) events.emit(name);
  expect(host.discard.mock.calls).toEqual([[123], [123], [123]]);
  expect(sender.listenerCount("did-start-navigation")).toBe(0);
  expect(sender.listenerCount("render-process-gone")).toBe(0);
});

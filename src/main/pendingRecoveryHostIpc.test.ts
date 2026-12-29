import { EventEmitter } from "node:events";
import { expect, it, vi } from "vitest";
import type { WebContents } from "electron";
import { IPC } from "../shared/ipc";
import { registerPendingRecoveryIpc } from "./pendingRecoveryHostIpc";

const channels = vi.hoisted(() => new Map<string, (event: unknown, input: unknown) => unknown>());
vi.mock("electron", () => ({
  ipcMain: { handle: (key: string, handle: (event: unknown, data: unknown) => unknown) => channels.set(key, handle) },
}));

function source() {
  return Object.assign(new EventEmitter(), { mainFrame: {}, isDestroyed: () => false }) as unknown as WebContents;
}

it("只向主窗口顶层文档开放未处理输入", async () => {
  const main = source();
  const secondary = source();
  const host = { list: vi.fn(), command: vi.fn() };
  registerPendingRecoveryIpc(() => main, () => host);
  for (const name of [IPC.pendingRecoveryList, IPC.pendingRecoveryCommand]) {
    const invoke = channels.get(name)!;
    for (const event of [
      { sender: secondary, senderFrame: secondary.mainFrame },
      { sender: main, senderFrame: {} },
      { sender: main, senderFrame: null },
    ]) {
      await expect(Promise.resolve().then(() => invoke(event, {}))).rejects.toThrow();
    }
  }
  expect(host.list).not.toHaveBeenCalled();
  expect(host.command).not.toHaveBeenCalled();
});

it.each(["did-start-navigation", "render-process-gone"])("投递检查期间 %s 后拒绝原窗口的请求，释放监听", async (name) => {
  const sender = source();
  const host = {
    list: vi.fn(),
    command: vi.fn(async (_input, current) => {
      expect(current()).toBe(true);
      (sender as EventEmitter).emit(name);
      expect(current()).toBe(false);
      return { ok: false, reason: "stale" } as const;
    }),
  };
  registerPendingRecoveryIpc(() => sender, () => host);
  const event = { sender, senderFrame: sender.mainFrame };
  channels.get(IPC.pendingRecoveryList)!(event, "session");
  expect(host.list).toHaveBeenCalledWith("session");
  await expect(channels.get(IPC.pendingRecoveryCommand)!(event, {})).resolves.toEqual({ ok: false, reason: "stale" });
  expect(sender.listenerCount("did-start-navigation")).toBe(0);
  expect(sender.listenerCount("render-process-gone")).toBe(0);
});


it("不能从附属窗口请求文件核对，原文档导航会撤销票据和在途操作", async () => {
  const sender = source();
  const host = { list: vi.fn(), command: vi.fn() };
  const approval = { list: vi.fn(), command: vi.fn(), discard: vi.fn() };
  registerPendingRecoveryIpc(() => sender, () => host, () => approval);
  const invoke = channels.get(IPC.pendingApprovalCommand)!;
  const other = source();
  expect(() => invoke({ sender: other, senderFrame: other.mainFrame }, {})).toThrow();
  expect(() => invoke({ sender, senderFrame: {} }, {})).toThrow();
  expect(approval.command).not.toHaveBeenCalled();
  const event = { sender, senderFrame: sender.mainFrame };
  invoke(event, { action: "review" });
  const stillOpen = approval.command.mock.calls[0]![2];
  expect(stillOpen()).toBe(true);
  (sender as EventEmitter).emit("did-start-navigation");
  expect(approval.discard).toHaveBeenCalledOnce();
  expect(stillOpen()).toBe(false);
  invoke(event, { action: "remove" });
  expect(approval.command.mock.calls[1]![2]()).toBe(true);
  (sender as EventEmitter).emit("render-process-gone");
  expect(approval.command.mock.calls[1]![2]()).toBe(false);
  (sender as EventEmitter).emit("destroyed");
  expect(sender.listenerCount("render-process-gone")).toBe(0);
  expect(sender.listenerCount("did-start-navigation")).toBe(0);
});

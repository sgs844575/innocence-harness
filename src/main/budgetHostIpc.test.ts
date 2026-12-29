import { beforeEach, expect, it, vi } from "vitest";
import { IPC } from "../shared/ipc";
import { registerBudgetIpc } from "./budgetHostIpc";

const handlers = vi.hoisted(() => new Map<string, (...args: unknown[]) => unknown>());
vi.mock("electron", () => ({ ipcMain: { handle: (name: string, handler: (...args: unknown[]) => unknown) =>
  handlers.set(name, handler) } }));
const window = { mainFrame: {}, isDestroyed: () => false };
const event = { sender: window, senderFrame: window.mainFrame };
const get = vi.fn(), update = vi.fn(), start = vi.fn(), available = vi.fn(() => true);
const input = { target: { kind: "session", id: "s" }, expectedRevision: 3, policy: { warnAt: 1, stopAt: 2 } };

beforeEach(() => {
  vi.clearAllMocks();
  handlers.clear();
  available.mockReturnValue(true);
  registerBudgetIpc(() => window as never, () => ({ get, update, available }), () => ({ start }));
});

it("只向主文档开放查询、预算编辑与带初始预算的后台请求", async () => {
  for (const invalid of [{}, { ...event, senderFrame: {} }, { ...event, sender: { ...window } }]) {
    expect(() => handlers.get(IPC.getBudget)!(invalid, input.target)).toThrow("Invalid message source");
    expect(() => handlers.get(IPC.updateBudget)!(invalid, input)).toThrow("Invalid message source");
    await expect(handlers.get(IPC.backgroundStart)!(invalid, "task")).rejects.toThrow("Invalid message source");
  }
  expect(get).not.toHaveBeenCalled();
  expect(update).not.toHaveBeenCalled();
  expect(start).not.toHaveBeenCalled();
  handlers.get(IPC.getBudget)!(event, input.target);
  handlers.get(IPC.updateBudget)!(event, input);
  await handlers.get(IPC.backgroundStart)!(event, "task", { budget: input.policy });
  expect(get).toHaveBeenCalledExactlyOnceWith(input.target);
  expect(update).toHaveBeenCalledExactlyOnceWith(input);
  expect(start).toHaveBeenCalledExactlyOnceWith("task", { budget: input.policy });
});

it("后台启动失败只传固定诊断", async () => {
  start.mockRejectedValueOnce(new Error("sensitive ledger"));
  await expect(handlers.get(IPC.backgroundStart)!(event, "task")).rejects.toThrow(/^Unable to start background job$/);
});

it("切换数据根或关闭时不创建任何后台会话，切换回滚后恢复", async () => {
  available.mockReturnValue(false);
  for (const opts of [undefined, { budget: input.policy }]) {
    await expect(handlers.get(IPC.backgroundStart)!(event, "task", opts)).rejects.toThrow();
  }
  expect(start).not.toHaveBeenCalled();
  available.mockReturnValue(true);
  await handlers.get(IPC.backgroundStart)!(event, "task");
  expect(start).toHaveBeenCalledOnce();
});

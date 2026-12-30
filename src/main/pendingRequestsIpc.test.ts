import { beforeEach, expect, it, vi } from "vitest";
import { IPC } from "../shared/ipc";
import { registerPendingRequestsIpc } from "./pendingRequestsIpc";

const handlers = vi.hoisted(() => new Map<string, (...args: unknown[]) => unknown>());
vi.mock("electron", () => ({ ipcMain: { handle: (key: string, callback: (...args: unknown[]) => unknown) =>
  handlers.set(key, callback) } }));
const owner = { mainFrame: {}, isDestroyed: () => false };
const event = { sender: owner, senderFrame: owner.mainFrame };
const ref = { kind: "question", sessionId: "s", requestId: "r", serial: 2 };
const list = vi.fn();
const locate = vi.fn();
beforeEach(() => {
  vi.resetAllMocks();
  registerPendingRequestsIpc(() => owner as never, () => ({ list, locate }));
});

it("聚合与定位只能从主窗口当前主文档读取", () => {
  for (const key of [IPC.listPendingRequests, IPC.locatePendingRequest]) {
    for (const source of [{}, { ...event, sender: { ...owner } }, { ...event, senderFrame: {} }]) {
      expect(() => handlers.get(key)!(source, ref)).toThrow();
    }
  }
  expect(list).not.toHaveBeenCalled();
  expect(locate).not.toHaveBeenCalled();
});

it("仅转交四字段定位身份，拒绝附加回答或其他操作", () => {
  const lookup = handlers.get(IPC.locatePendingRequest)!;
  for (const value of [undefined, null, [], {}, { ...ref, kind: "other" }, { ...ref, serial: 0 },
    { ...ref, serial: Infinity }, { ...ref, requestId: "" }, { ...ref, answers: [] }, { ...ref, sessionId: 12 }])
    expect(lookup(event, value)).toEqual({ ok: false, reason: "expired" });
  expect(locate).not.toHaveBeenCalled();
  locate.mockReturnValue({ ok: false, reason: "archived" });
  expect(lookup(event, ref)).toEqual({ ok: false, reason: "archived" });
  expect(locate).toHaveBeenCalledExactlyOnceWith(ref);
  handlers.get(IPC.listPendingRequests)!(event);
  expect(list).toHaveBeenCalledOnce();
});

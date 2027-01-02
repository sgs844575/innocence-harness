import { beforeEach, expect, it, vi } from "vitest";
import type { BrowserWindow } from "electron";
import { IPC } from "../shared/ipc";
import { registerDataRootMigrationIpc } from "./dataRootMigrationIpc";
import { registerScannedPageIpc } from "./scannedPageIpc";

const mock = vi.hoisted(() => ({
  handlers: new Map<string, (...args: unknown[]) => Promise<unknown>>(),
  pick: vi.fn(), preview: vi.fn(), confirm: vi.fn(), cancel: vi.fn(), render: vi.fn(), count: vi.fn(),
}));
vi.mock("electron", () => ({
  ipcMain: { handle: (key: string, handler: never) => mock.handlers.set(key, handler) },
  dialog: { showOpenDialog: mock.pick },
}));
vi.mock("./dataRootMigration", () => ({ createDataRootMigration: () => mock }));
vi.mock("./attachments", () => ({ renderScannedPage: mock.render, getScannedPageCount: mock.count }));

const event = { sender: { mainFrame: {}, isDestroyed: () => false, send: vi.fn() }, senderFrame: {} };
const busy = vi.fn();
const invalidate = vi.fn();
const invoke = (channel: string, ...args: unknown[]) => mock.handlers.get(channel)!(event, ...args);
const preview = { ok: true, current: "/from", target: "/data/.innocence", existing: true, additional: 1, token: "once" };
const inspect = () => invoke(IPC.appPreviewDataRoot, "/data");
const confirm = () => invoke(IPC.appSetDataRoot, "/data", "once");
beforeEach(() => {
  vi.resetAllMocks();
  mock.handlers.clear();
  event.senderFrame = event.sender.mainFrame;
  const win = { isDestroyed: () => false, webContents: event.sender } as unknown as BrowserWindow;
  registerDataRootMigrationIpc(() => win, busy, async (commit) => {
    // 迁移期间其他服务拒绝新请求，此时复核不能阻断已经获准的迁移本身。
    busy.mockReturnValue(true);
    try { return await commit(invalidate); }
    finally { busy.mockReturnValue(false); }
  });
  registerScannedPageIpc(() => win.webContents);
  mock.pick.mockResolvedValue({ canceled: false, filePaths: ["/data"] });
  mock.preview.mockResolvedValue(preview);
  mock.confirm.mockImplementation(async (_parent, _token, begin) => { begin(); return { ok: true }; });
});

it("requires the main document's selected directory and a one-use confirmation", async () => {
  await expect(inspect()).rejects.toThrow("Folder unavailable");
  await invoke(IPC.appPickDirectory);
  await expect(invoke(IPC.appPreviewDataRoot, "/other")).rejects.toThrow();
  expect(await inspect()).toEqual(preview);
  expect(mock.confirm).not.toHaveBeenCalled();
  expect(await invoke(IPC.appSetDataRoot, "/data")).toEqual({ ok: false, error: "changed" });
  const first = confirm();
  expect(await confirm()).toEqual({ ok: false, error: "changed" });
  expect(await first).toEqual({ ok: true });
  expect(event.sender.send).toHaveBeenCalledWith(IPC.appCopyingDataRoot, "once");
  expect(mock.confirm).toHaveBeenCalledOnce();
  expect(invalidate).toHaveBeenCalledOnce();
});

it("rejects canceled selections, a replaced window, stale data and changes to running tasks", async () => {
  await invoke(IPC.appPickDirectory);
  await inspect();
  await invoke(IPC.appCancelDataRoot);
  expect(await confirm()).toEqual({ ok: false, error: "changed" });
  await invoke(IPC.appPickDirectory);
  await inspect();
  busy.mockReturnValueOnce(true);
  expect(await confirm()).toEqual({ ok: false, error: "busy" });
  expect(await confirm()).toEqual({ ok: false, error: "changed" });
  await inspect();
  mock.confirm.mockResolvedValueOnce({ ok: false, error: "changed" });
  expect(await confirm()).toEqual({ ok: false, error: "changed" });
  await inspect();
  event.senderFrame = {};
  expect(await confirm()).toEqual({ ok: false, error: "changed" });
  expect(invalidate).not.toHaveBeenCalled();
  expect(event.sender.send).not.toHaveBeenCalled();
  expect(mock.confirm).toHaveBeenCalledOnce();
});

it("does not expose attachment contents or native renderer errors to other documents", async () => {
  const ref = { key: "fixture" };
  event.senderFrame = {};
  await expect(invoke(IPC.scannedPageRender, ref, 1)).rejects.toThrow("Invalid message source");
  expect(mock.render).not.toHaveBeenCalled();
  event.senderFrame = event.sender.mainFrame;
  mock.render.mockRejectedValueOnce(new Error("secret /tmp/private")).mockRejectedValueOnce(new Error("page-invalid"));
  await expect(invoke(IPC.scannedPageRender, ref, 1)).rejects.toThrow(/^page-failed$/);
  await expect(invoke(IPC.scannedPageRender, ref, 0)).rejects.toThrow(/^page-invalid$/);
  mock.count.mockResolvedValue(2);
  expect(await invoke(IPC.scannedPageCount, ref)).toBe(2);
});

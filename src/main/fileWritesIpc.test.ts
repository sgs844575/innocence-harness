import { expect, it, vi } from "vitest";
import { FileWriteChannels as channels } from "../shared/fileWrites";
import { registerFileWriteIpc } from "./fileWritesIpc";

const handlers = vi.hoisted(() => new Map<string, (...args: unknown[]) => unknown>());
vi.mock("electron", () => ({ ipcMain: { handle: (key: string, callback: (...args: unknown[]) => unknown) =>
  handlers.set(key, callback) } }));

it("accepts only the current main document and two opaque identity strings", () => {
  const sender = { isDestroyed: () => false, mainFrame: {} };
  const event = { sender, senderFrame: sender.mainFrame };
  const host = { snapshot: vi.fn(() => ({ revision: 0, records: [] })), locate: vi.fn(() => null) };
  registerFileWriteIpc(() => sender as never, () => host);
  for (const key of [channels.fileWrites, channels.locateFileWrite]) {
    for (const bad of [{ ...event, sender: { ...sender } }, { sender }, { ...event, senderFrame: {} }]) {
      expect(() => handlers.get(key)!(bad, "s", "i")).toThrow("Invalid message source");
    }
  }
  expect(host.snapshot).not.toHaveBeenCalled();
  expect(handlers.get(channels.fileWrites)!(event)).toEqual({ revision: 0, records: [] });
  const locate = handlers.get(channels.locateFileWrite)!;
  expect(locate(event, "s", { invocationId: "i" })).toBeNull();
  expect(host.locate).not.toHaveBeenCalled();
  expect(locate(event, "s", "i")).toBeNull();
  expect(host.locate).toHaveBeenCalledExactlyOnceWith("s", "i");
  sender.isDestroyed = () => true;
  expect(() => locate(event, "s", "i")).toThrow("Invalid message source");
});

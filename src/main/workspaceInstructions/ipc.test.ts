import { expect, it, vi } from "vitest";
import { EventEmitter } from "node:events";
import { randomUUID } from "node:crypto";
import { instructionChannels as channels } from "../../shared/workspaceInstructionsIpc";
import { registerInstructionIpc } from "./ipc";
import type { InstructionClient, InstructionHost } from "./host";

const handlers = vi.hoisted(() => new Map<string, (...args: unknown[]) => unknown>());
const dialog = vi.hoisted(() => vi.fn());
vi.mock("electron", () => ({ dialog: { showOpenDialog: dialog },
  ipcMain: { handle: (name: string, callback: (...args: unknown[]) => unknown) => handlers.set(name, callback) },
}));

const ref = { sessionId: "s", createdAt: 0 };
const key = randomUUID();
function fixture() {
  const sender = Object.assign(new EventEmitter(), { mainFrame: {}, isDestroyed: () => false });
  const window = { webContents: sender, isDestroyed: () => false };
  const event = { sender, senderFrame: sender.mainFrame };
  const host = {
    sessions: vi.fn(() => []), read: vi.fn(() => ({ state: "unstarted" })), invalidate: vi.fn(),
    sources: vi.fn(), prepare: vi.fn(), decide: vi.fn(),
    pick: vi.fn((client: InstructionClient) => client.pick("project")),
  };
  registerInstructionIpc(() => window as never, () => host as unknown as InstructionHost);
  return { host, sender, window, event, invoke: (channel: string, ...args: unknown[]) => handlers.get(channel)!(event, ...args) };
}

it("旧窗口、子文档、绝对路径、伪选项与多余字段均无法触发导入", async () => {
  const { invoke, event, host } = fixture();
  for (const channel of Object.values(channels)) {
    for (const bad of [{}, { ...event, sender: { ...event.sender } }, { ...event, senderFrame: {} }])
      await expect(handlers.get(channel)!(bad, ref, "preview")).rejects.toThrow("Invalid message source");
  }
  for (const [channel, ...args] of [
    [channels.instructionSessions, false],
    [channels.readInstructions, { ...ref, path: "a" }, "preview"],
    [channels.readInstructions, { ...ref, createdAt: NaN }, "preview"],
    [channels.readInstructions, { ...ref, sessionId: "../id" }, "preview"],
    [channels.readInstructions, ref, "write"],
    [channels.instructionSources, "/source"],
    [channels.pickInstructionFile, key, "a.txt"],
    [channels.previewInstructionImport, key, "a.txt"],
    [channels.previewInstructionImport, key, key, {}],
    [channels.decideInstructionImport, key, "yes"],
    [channels.decideInstructionImport, key, "confirm", "replacement"],
  ] as const) await expect(invoke(channel, ...args)).rejects.toThrow("Instructions unavailable");
  for (const method of Object.values(host)) expect(method).not.toHaveBeenCalled();
  await expect(invoke(channels.readInstructions, ref, "actual")).resolves.toEqual({ state: "unstarted" });
  host.prepare.mockRejectedValueOnce(new Error("private-text"));
  await expect(invoke(channels.previewInstructionImport, key, key)).rejects.toThrow("Instructions unavailable");
});

it("只能选择当前主机对话框提供的单一文件，页面导航立即让旧文档失效", async () => {
  const { host, window, sender, invoke } = fixture();
  dialog.mockResolvedValueOnce({ canceled: false, filePaths: ["a", "b"] });
  await expect(invoke(channels.pickInstructionFile, key)).resolves.toBeNull();
  expect(dialog).toHaveBeenCalledWith(window, { defaultPath: "project", properties: ["openFile"] });
  dialog.mockResolvedValueOnce({ canceled: true, filePaths: ["a"] });
  await expect(invoke(channels.pickInstructionFile, key)).resolves.toBeNull();
  const caller = host.pick.mock.calls[0][0];
  sender.emit("did-start-navigation", { isSameDocument: true, isMainFrame: true });
  expect(caller.current()).toBe(true);
  dialog.mockResolvedValueOnce({ canceled: false, filePaths: ["a"] });
  const pending = invoke(channels.pickInstructionFile, key);
  sender.emit("did-start-navigation", { isSameDocument: false, isMainFrame: true });
  expect(caller.current()).toBe(false);
  await expect(pending).rejects.toThrow("Instructions unavailable");
  expect(host.invalidate).toHaveBeenCalledExactlyOnceWith(caller.document);
  dialog.mockResolvedValueOnce({ canceled: false, filePaths: ["b"] });
  await expect(invoke(channels.pickInstructionFile, key)).resolves.toBe("b");
  expect(host.pick.mock.calls.at(-1)![0].document).not.toBe(caller.document);
  expect(sender.listenerCount("did-start-navigation")).toBe(1);
});

it("渲染进程失效后，保留同一个窗口也不能使用旧文档的确认票据", async () => {
  const { host, sender, invoke } = fixture();
  dialog.mockResolvedValueOnce({ canceled: false, filePaths: ["test"] });
  const pending = invoke(channels.pickInstructionFile, key);
  const caller = host.pick.mock.calls[0][0];
  sender.emit("render-process-gone");
  await expect(pending).rejects.toThrow("Instructions unavailable");
  expect(caller.current()).toBe(false);
  expect(host.invalidate).toHaveBeenCalledOnce();
  sender.emit("destroyed");
  expect(sender.listenerCount("render-process-gone")).toBe(0);
  expect(sender.listenerCount("did-start-navigation")).toBe(0);
});

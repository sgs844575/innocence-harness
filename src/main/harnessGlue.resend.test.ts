import fs from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { HarnessRuntime } from "@innocenceharness/harness-electron";
import { bindSessionTaskRoute, deleteChatSession, initHarness, resendChatTurn } from "./harnessGlue";
import { appendMessage, createSession, getSessionTranscriptPath, initSessionStore, listMessages } from "./sessions";

const host = vi.hoisted(() => ({ root: "" }));
vi.mock("./appDataRoot", () => ({ appDataRoot: () => host.root }));
vi.mock("./appWindow", () => ({ getMainWindow: () => undefined }));
vi.mock("./theme", () => ({ setTheme: vi.fn() }));
vi.mock("./logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock("electron", () => ({
  app: { isPackaged: false, getLocale: () => "en-US", getName: () => "test" },
  dialog: {}, shell: {}, Notification: { isSupported: () => false },
  powerMonitor: { getSystemIdleTime: () => 0, on: vi.fn(), removeListener: vi.fn() },
}));

it("删除失败后继续保留任务绑定，不允许用重发绕过保护", async () => {
  host.root = fs.mkdtempSync(path.join(tmpdir(), "delete-bound-"));
  try {
    initSessionStore(host.root);
    await initHarness();
    const { id } = createSession();
    bindSessionTaskRoute(id, "task", "review");
    const lock = vi.spyOn(fs, "renameSync").mockImplementation(() => { throw new Error("locked"); });
    await expect(deleteChatSession(id)).rejects.toThrow();
    lock.mockRestore();
    expect(() => resendChatTurn(id, "missing", "question")).toThrow("task-bound");
  } finally {
    vi.restoreAllMocks();
    fs.rmSync(host.root, { recursive: true, force: true });
  }
});

it("转录写入中断时不回退运行时、不发新消息，也不留下临时文件", async () => {
  host.root = fs.mkdtempSync(path.join(tmpdir(), "resend-failure-"));
  try {
    initSessionStore(host.root);
    await initHarness();
    const { id } = createSession();
    appendMessage(id, { id: "original", role: "user", parts: [{ type: "text", text: "原问题" }], createdAt: 1 });
    const file = getSessionTranscriptPath(id)!;
    const original = fs.readFileSync(file);
    const rewind = vi.spyOn(HarnessRuntime.prototype, "rewindHistory");
    const send = vi.spyOn(HarnessRuntime.prototype, "send").mockRejectedValue(new Error("unexpected send"));
    vi.spyOn(fs, "fsyncSync").mockImplementationOnce(() => { throw new Error("disk full"); });
    expect(() => resendChatTurn(id, "original", "新问题")).toThrow("disk full");
    expect(rewind).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
    expect(listMessages(id).map((m) => m.id)).toEqual(["original"]);
    expect(fs.readFileSync(file)).toEqual(original);
    expect(fs.readdirSync(path.dirname(file))).toEqual([path.basename(file)]);
  } finally {
    vi.restoreAllMocks();
    fs.rmSync(host.root, { recursive: true, force: true });
  }
});

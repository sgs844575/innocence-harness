import fs from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { HarnessRuntime } from "@innocenceharness/harness-electron";
import { PDFDocument } from "@napi-rs/canvas";
import { acceptResend, bindSessionTaskRoute, deleteChatSession, initHarness, notePersistedTaskSession, pendingInputHost, resendChatTurn, setTaskScanReady } from "./harnessGlue";
import * as attachmentModel from "./attachmentModel";
import { attachmentStore, importAttachmentFromBytes, renderScannedPage } from "./attachments";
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

it("仅含扫描件的输入可重发，对象丢失、模型切换或输入超限时不截断原始轮次", async () => {
  host.root = fs.mkdtempSync(path.join(tmpdir(), "resend-pages-"));
  try {
    initSessionStore(host.root);
    await initHarness();
    const { id } = createSession({ workspaceRoot: host.root });
    const file = new PDFDocument();
    file.beginPage(100, 80).fillRect(4, 8, 20, 10);
    file.endPage();
    const { part } = await importAttachmentFromBytes("scan.pdf", file.close());
    const page = await renderScannedPage(part.source, 1);
    part.representations = [page];
    appendMessage(id, { id: "q", role: "user", parts: [part], createdAt: 1 });
    appendMessage(id, { id: "a", role: "assistant", parts: [{ type: "text", text: "old answer" }], createdAt: 2 });
    const before = fs.readFileSync(getSessionTranscriptPath(id)!);
    const send = vi.spyOn(HarnessRuntime.prototype, "send").mockResolvedValue(undefined);
    const model = vi.spyOn(attachmentModel, "attachmentModel").mockReturnValue({ inputImage: false });
    await expect(acceptResend(id, "q", "")).rejects.toThrow("model-image-required");
    model.mockReturnValue({ inputImage: true, maxInput: 1 });
    await expect(acceptResend(id, "q", "")).rejects.toThrow("model-input-limit");
    model.mockReturnValue({ inputImage: true, maxInput: 4096 });
    await attachmentStore().delete(page.content.key);
    await expect(acceptResend(id, "q", "")).rejects.toThrow("source-missing");
    expect(listMessages(id).map((message) => message.id)).toEqual(["q", "a"]);
    expect(fs.readFileSync(getSessionTranscriptPath(id)!)).toEqual(before);
    expect(send).not.toHaveBeenCalled();
    expect(await renderScannedPage(part.source, 1)).toEqual(page);
    await acceptResend(id, "q", "", "replacement");
    expect(send).toHaveBeenCalledOnce();
    expect(send.mock.calls[0]![0].text).toEqual({ role: "user", parts: [part] });
    expect(listMessages(id)[0]).toMatchObject({ id: "replacement", parts: [part] });
  } finally {
    vi.restoreAllMocks();
    fs.rmSync(host.root, { recursive: true, force: true });
  }
}, 20_000);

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


it("旧任务工作树尚未恢复时不能改向项目根发送或重发", async () => {
  host.root = fs.mkdtempSync(path.join(tmpdir(), "unavailable-task-"));
  try {
    initSessionStore(host.root);
    await initHarness();
    const { id } = createSession({ workspaceRoot: host.root });
    appendMessage(id, { id: "original", role: "user", parts: [{ type: "text", text: "Original" }], createdAt: 1 });
    const file = getSessionTranscriptPath(id)!;
    const original = fs.readFileSync(file);
    notePersistedTaskSession(id);
    const send = vi.spyOn(HarnessRuntime.prototype, "send").mockResolvedValue(undefined);
    await expect(pendingInputHost.send(id, "Next")).rejects.toThrow("Session unavailable");
    expect(() => resendChatTurn(id, "original", "Replacement")).toThrow("task-bound");
    expect(send).not.toHaveBeenCalled();
    expect(listMessages(id).map(m => m.id)).toEqual(["original"]);
    expect(fs.readFileSync(file)).toEqual(original);
  } finally {
    vi.restoreAllMocks();
    fs.rmSync(host.root, { recursive: true, force: true });
  }
});


it("启动扫描尚未核实的旧会话不能落到普通项目根，核实后解除", async () => {
  host.root = fs.mkdtempSync(path.join(tmpdir(), "scan-task-"));
  try {
    initSessionStore(host.root);
    await initHarness();
    const { id } = createSession({ workspaceRoot: host.root });
    initSessionStore(host.root);
    setTaskScanReady(false);
    const send = vi.spyOn(HarnessRuntime.prototype, "send").mockResolvedValue(undefined);
    await expect(pendingInputHost.send(id, "Test")).rejects.toThrow("Session unavailable");
    expect(() => resendChatTurn(id, "unknown", "Retry")).toThrow("Session unavailable");
    expect(send).not.toHaveBeenCalled();
    expect(listMessages(id)).toHaveLength(0);
    setTaskScanReady(true);
    await pendingInputHost.send(id, "Test");
    expect(send).toHaveBeenCalledOnce();
  } finally {
    setTaskScanReady(false);
    vi.restoreAllMocks();
    fs.rmSync(host.root, { recursive: true, force: true });
  }
});

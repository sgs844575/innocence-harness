import fs, { mkdtemp, rm, writeFile } from "node:fs/promises";
import syncFs from "node:fs";
import os from "node:os";
import path from "node:path";
import { getEventListeners } from "node:events";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { PermissionAsk } from "@innocenceharness/harness-electron";
import { IPC } from "../shared/ipc";
import type { ApprovalLease, ApprovalLifecycle } from "./approvalLifecycle";
import { createPermissionActions, type PendingPermissionRegistry } from "./permissionActions";
import { cancelPendingAsks, createRuntimeHooks, QUESTION_AUTO_CONTINUE_TIMEOUT_MS, shutdownPendingAsks } from "./runtimeHooks";

const send = vi.hoisted(() => vi.fn());
vi.mock("./appWindow", () => ({ getMainWindow: () => ({ isDestroyed: () => false, webContents: { send } }) }));
vi.mock("./sessions", () => ({ updateMessage: vi.fn(), updateContextUsage: vi.fn() }));
vi.mock("./logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}
function fixture(root?: string) {
  const pending: PendingPermissionRegistry = new Map();
  const settle = vi.fn<ApprovalLease["settle"]>().mockResolvedValue(true);
  const open = vi.fn<ApprovalLifecycle["open"]>().mockResolvedValue({ settle });
  const closing = vi.fn(() => false);
  const finished = vi.fn();
  const notify = vi.fn();
  const publish = vi.fn();
  const auto = vi.fn(() => false);
  const hooks = createRuntimeHooks(pending, notify, auto, () => root, undefined, { open, closing, finished });
  const actions = createPermissionActions(pending, () => root, publish);
  const controller = new AbortController();
  const input: PermissionAsk = {
    requestId: "req", signal: controller.signal, workspaceRoot: root, origin: { kind: "main", routeId: "main" },
    call: {
      toolCallId: "call", invocationId: "invocation", toolName: "Read", args: { path: "guide" },
      resource: { kind: "path", action: "read", scope: "guide" },
    },
  };
  const ask = (id = "req", session = "session") =>
    hooks.askPermission(session, "message", { ...input, requestId: id });
  async function preview(kind: "allow" | "deny" = "allow") {
    const response = await actions.preview("req", kind);
    if (!response.ok) throw new Error(response.reasonCode);
    return { save: { token: response.token } };
  }
  return { pending, ask, input, controller, settle, open, closing, finished, hooks, actions, preview, notify, publish, auto };
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  send.mockReset();
});

describe("实时审批登记与结算", () => {
  it("窗口替换期间推送失败的卡仍可完整回放和显式答复", async () => {
    const f = fixture();
    send.mockImplementationOnce(() => { throw new Error("window unavailable"); });
    const pending = f.ask();
    await Promise.resolve();
    expect(f.actions.listPending("session").map(item => item.requestId)).toEqual(["req"]);
    expect(f.settle).not.toHaveBeenCalled();
    expect(await f.actions.respond("req", "deny")).toEqual({ ok: true });
    expect(await pending).toBe("deny");
    expect(f.settle).toHaveBeenCalledExactlyOnceWith("deny");
    expect(f.actions.listPending("session")).toHaveLength(0);
  });

  it.each(["allow", "allowSession", "deny"] as const)("先完成登记再公开，持久决定之前不放行 %s 或重复决定", async (choice) => {
    const f = fixture();
    const opened = deferred<ApprovalLease>();
    const saved = deferred<boolean>();
    f.open.mockReturnValueOnce(opened.promise);
    f.settle.mockReturnValueOnce(saved.promise);
    const result = vi.fn();
    const answer = f.ask().then(result);
    expect(f.open).toHaveBeenCalledExactlyOnceWith("session", "message", f.input, expect.any(Function));
    expect(f.actions.listPending("session")).toEqual([]);
    expect(f.notify).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
    opened.resolve({ settle: f.settle });
    await opened.promise;
    expect(f.notify).toHaveBeenCalledExactlyOnceWith("permission", "session");
    expect(f.actions.listPending("session")).toHaveLength(1);
    const note = choice === "deny" ? { note: " keep whitespace " } : undefined;
    const first = f.actions.respond("req", choice, note);
    expect(f.settle).toHaveBeenCalledExactlyOnceWith(choice === "deny" ? "deny" : "allow");
    expect(await f.actions.respond("req", "allow")).toEqual({ ok: false, reasonCode: "stale" });
    expect(result).not.toHaveBeenCalled();
    saved.resolve(true);
    expect(await first).toEqual({ ok: true });
    await answer;
    expect(result).toHaveBeenCalledExactlyOnceWith(note ? { response: "deny", note: note.note } : choice);
    expect(f.pending.size).toBe(0);
    expect(getEventListeners(f.controller.signal, "abort")).toHaveLength(0);
    expect(send.mock.calls.map(([channel]) => channel)).toEqual([IPC.chatPermission, IPC.chatPermissionSettled]);
  });

  it.each(["abort", "stop", "shutdown", "closing", "timeout"])("登记途中 %s，拿到记录后只结算不发卡", async (cause) => {
    vi.useFakeTimers();
    const f = fixture();
    f.auto.mockReturnValue(true);
    const opening = deferred<ApprovalLease>();
    f.open.mockReturnValueOnce(opening.promise);
    const answer = f.ask();
    let drain: Promise<void> | undefined;
    if (cause === "abort") f.controller.abort();
    if (cause === "stop") cancelPendingAsks(f.pending, "session");
    if (cause === "shutdown") drain = shutdownPendingAsks(f.pending);
    if (cause === "closing") f.closing.mockReturnValue(true);
    if (cause === "timeout") await vi.advanceTimersByTimeAsync(QUESTION_AUTO_CONTINUE_TIMEOUT_MS);
    const publish = f.open.mock.calls[0]![3];
    expect(publish?.()).toBe(cause === "shutdown" || cause === "closing");
    opening.resolve({ settle: f.settle });
    expect(await answer).toBe("deny");
    await drain;
    expect(f.settle).toHaveBeenCalledExactlyOnceWith(cause === "shutdown" || cause === "closing" ? "shutdown" : "cancel");
    expect(send).not.toHaveBeenCalled();
    expect(f.notify).not.toHaveBeenCalled();
    expect(publish?.()).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
    expect(getEventListeners(f.controller.signal, "abort")).toHaveLength(0);
  });

  it.each(["open", "stale", "failure"] as const)("持久层拒绝或异常 %s 不留可执行卡片，不泄漏错误", async (failure) => {
    const f = fixture();
    if (failure === "open") f.open.mockRejectedValueOnce(new Error("private-value"));
    if (failure === "stale") f.settle.mockResolvedValueOnce(false);
    if (failure === "failure") f.settle.mockRejectedValueOnce(new Error("private-value"));
    const result = f.ask();
    await Promise.resolve();
    if (failure !== "open") {
      expect(await f.actions.respond("req", "allow")).toEqual({
        ok: false, reasonCode: failure === "stale" ? "expired" : "writeFailed",
      });
    }
    expect(await result).toBe("deny");
    expect(f.pending.size).toBe(0);
    expect(await f.actions.respond("req", "allowSession")).toEqual({ ok: false, reasonCode: "expired" });
    expect(JSON.stringify(send.mock.calls)).not.toContain("private-value");
    if (failure === "open") expect(send).not.toHaveBeenCalled();
  });

  it.each(["shutdown", "abort", "stop", "timeout", "closing"])("许可落盘期间 %s 使迟到允许失效", async (cause) => {
    vi.useFakeTimers();
    const f = fixture();
    f.auto.mockReturnValue(true);
    const saved = deferred<boolean>();
    f.settle.mockReturnValueOnce(saved.promise);
    const decision = f.ask();
    await Promise.resolve();
    const submit = f.actions.respond("req", "allowSession");
    const finished = vi.fn();
    let draining: Promise<void> | undefined;
    if (cause === "shutdown") draining = shutdownPendingAsks(f.pending).then(finished);
    if (cause === "abort") f.controller.abort();
    if (cause === "stop") cancelPendingAsks(f.pending, "session");
    if (cause === "timeout") await vi.advanceTimersByTimeAsync(QUESTION_AUTO_CONTINUE_TIMEOUT_MS);
    if (cause === "closing") f.closing.mockReturnValue(true);
    await Promise.resolve();
    expect(finished).not.toHaveBeenCalled();
    saved.resolve(true);
    expect(await submit).toMatchObject({ ok: false, reasonCode: "expired" });
    expect(await decision).toBe("deny");
    await draining;
    expect(f.settle).toHaveBeenCalledExactlyOnceWith("allow");
    expect(f.pending.size).toBe(0);
    expect(send.mock.calls.map(([channel]) => channel)).toEqual([IPC.chatPermission, IPC.chatPermissionSettled]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("等待停机结算完成，隐藏登记和已公开审批各一次，关闭后再无新卡", async () => {
    const f = fixture();
    const late = deferred<ApprovalLease>();
    const saved = deferred<boolean>();
    const first = f.ask();
    await Promise.resolve();
    f.open.mockReturnValueOnce(late.promise);
    const second = f.ask("late");
    f.settle.mockReturnValueOnce(saved.promise);
    const complete = vi.fn();
    const shutdown = shutdownPendingAsks(f.pending).then(complete);
    expect(f.pending.size).toBe(0);
    expect(await f.ask("new")).toBe("deny");
    expect(f.open).toHaveBeenCalledTimes(2);
    saved.resolve(true);
    expect(await first).toBe("deny");
    expect(complete).not.toHaveBeenCalled();
    const transfer = vi.fn<ApprovalLease["settle"]>().mockResolvedValue(true);
    late.resolve({ settle: transfer });
    await shutdown;
    expect(await second).toBe("deny");
    expect(f.settle).toHaveBeenCalledExactlyOnceWith("shutdown");
    expect(transfer).toHaveBeenCalledExactlyOnceWith("shutdown");
    expect(f.notify).toHaveBeenCalledOnce();
  });

  it("关闭时同步中止尚未公开的登记、可见审批和已撤卡的结算，禁止回合继续执行", async () => {
    const f = fixture();
    const opening = deferred<ApprovalLease>();
    const saving = deferred<boolean>();
    const stopped = new Set<string>();
    const proceeded: string[] = [];
    const run = async (id: string) => {
      await f.ask(id, id);
      if (!stopped.has(id)) proceeded.push(id);
    };
    f.open.mockReturnValueOnce(opening.promise);
    const runs = [run("opening"), run("published"), run("saving")];
    await Promise.resolve();
    f.settle.mockReturnValueOnce(saving.promise);
    const reply = f.actions.respond("saving", "allow");
    cancelPendingAsks(f.pending, "saving");
    expect([...f.pending.keys()]).toEqual(["published"]);
    const drain = shutdownPendingAsks(f.pending, (id) => stopped.add(id));
    expect(stopped).toEqual(new Set(["opening", "published", "saving"]));
    await run("late");
    saving.resolve(true);
    opening.resolve({ settle: f.settle });
    await Promise.all([...runs, drain, reply]);
    expect(proceeded).toEqual([]);
  });

  it("同一回合有已答、落盘中、未答和登记中四项，关机逐项封存并等待最后一笔，重入不重复结算", async () => {
    const f = fixture();
    const writing = deferred<boolean>();
    const suspending = deferred<boolean>();
    const opening = deferred<ApprovalLease>();
    const late = deferred<boolean>();
    const allow = vi.fn<ApprovalLease["settle"]>().mockReturnValue(writing.promise);
    const suspend = vi.fn<ApprovalLease["settle"]>().mockReturnValue(suspending.promise);
    const last = vi.fn<ApprovalLease["settle"]>().mockReturnValue(late.promise);
    f.open.mockResolvedValueOnce({ settle: f.settle }).mockResolvedValueOnce({ settle: allow })
      .mockResolvedValueOnce({ settle: suspend }).mockReturnValueOnce(opening.promise);
    const ask = (id: string) => f.hooks.askPermission("session", "message", {
      ...f.input, requestId: id, call: { ...f.input.call, invocationId: "invocation-" + id },
    });
    const answered = ask("answered");
    const saving = ask("saving");
    const visible = ask("visible");
    const hidden = ask("hidden");
    await Promise.resolve();
    expect(f.actions.listPending("session").map((event) => event.requestId)).toEqual(["answered", "saving", "visible"]);
    expect(await f.actions.respond("answered", "deny", { note: "only this call" })).toEqual({ ok: true });
    expect(await answered).toEqual({ response: "deny", note: "only this call" });
    const permission = f.actions.respond("saving", "allow");
    const done = vi.fn();
    const shutdown = shutdownPendingAsks(f.pending).then(done);
    const repeated = shutdownPendingAsks(f.pending).then(done);
    f.controller.abort();
    expect(f.actions.listPending("session")).toEqual([]);
    expect(await f.actions.respond("visible", "allow")).toMatchObject({ ok: false, reasonCode: "expired" });
    expect(f.settle).toHaveBeenCalledExactlyOnceWith("deny");
    expect(allow).toHaveBeenCalledExactlyOnceWith("allow");
    expect(suspend).toHaveBeenCalledExactlyOnceWith("shutdown");
    suspending.resolve(true);
    writing.resolve(true);
    opening.resolve({ settle: last });
    expect(await permission).toEqual({ ok: false, reasonCode: "expired" });
    expect(await Promise.all([saving, visible])).toEqual(["deny", "deny"]);
    expect(last).toHaveBeenCalledExactlyOnceWith("shutdown");
    expect(done).not.toHaveBeenCalled();
    late.resolve(false);
    await Promise.all([shutdown, repeated]);
    expect(await hidden).toBe("deny");
    expect(done).toHaveBeenCalledTimes(2);
    expect(send.mock.calls.filter(([topic]) => topic === IPC.chatPermissionSettled).map(([, data]) => data.requestId))
      .toEqual(["answered", "saving", "visible"]);
    expect(getEventListeners(f.controller.signal, "abort")).toHaveLength(0);
  });

  it("无持久记录的实时请求可独立答复，取消会话不干扰另一会话的登记", async () => {
    const f = fixture();
    const opening = deferred<ApprovalLease>();
    f.open.mockReturnValueOnce(opening.promise).mockResolvedValueOnce(undefined);
    const waiting = f.ask("a", "one");
    const realtime = f.ask("b", "two");
    cancelPendingAsks(f.pending, "one");
    await Promise.resolve();
    expect(f.actions.listPending("two")).toHaveLength(1);
    expect(await f.actions.respond("b", "allowSession")).toEqual({ ok: true });
    expect(await realtime).toBe("allowSession");
    opening.resolve({ settle: f.settle });
    expect(await waiting).toBe("deny");
    expect(f.settle).toHaveBeenCalledExactlyOnceWith("cancel");
    expect(f.pending.size).toBe(0);
  });

  it("真实工具结果按执行编号结清，不借用同名工具或模型调用编号", () => {
    const { hooks, finished } = fixture();
    hooks.onTool("session", "message", { type: "toolCall", id: "same", invocationId: "a", toolName: "Read", args: {} });
    const result = { type: "toolResult", toolCallId: "same", content: "done", durationMs: 0 } as const;
    hooks.onTool("session", "message", result);
    hooks.onTool("session", "message", { ...result, invocationId: "b" });
    hooks.onTool("session", "message", { ...result, invocationId: "a", isError: true });
    expect(finished.mock.calls).toEqual([["session", "message", "b"], ["session", "message", "a"]]);
  });
});

describe("持久审批与项目规则", () => {
  it.each(["allow", "deny"] as const)("保存 %s 前必须先结算，规则写失败仍可重试，不二次消费", async (kind) => {
    const root = await mkdtemp(path.join(os.tmpdir(), "live-approval-"));
    const f = fixture(root);
    const saved = deferred<boolean>();
    try {
      await writeFile(path.join(root, "guide"), "demo", "utf8");
      const decision = f.ask();
      await Promise.resolve();
      const options = await f.preview(kind);
      expect(f.settle).not.toHaveBeenCalled();
      f.settle.mockReturnValueOnce(saved.promise);
      const link = vi.spyOn(syncFs, "linkSync").mockImplementationOnce(() => { throw new Error("denied"); });
      const failure = f.actions.respond("req", kind, options);
      expect(f.settle).toHaveBeenCalledExactlyOnceWith(kind);
      expect(link).not.toHaveBeenCalled();
      saved.resolve(true);
      expect(await failure).toMatchObject({ ok: false, reasonCode: "writeFailed" });
      link.mockRestore();
      expect(f.pending.has("req")).toBe(true);
      expect(await f.actions.respond("req", kind, options)).toEqual({ ok: true });
      expect(await decision).toBe(kind);
      expect(f.settle).toHaveBeenCalledOnce();
      expect(f.publish).toHaveBeenCalledOnce();
    } finally {
      saved.resolve(false);
      await shutdownPendingAsks(f.pending);
      await rm(root, { recursive: true, force: true });
    }
  });

  it("写入临时规则文件时关机，等待清理且不发布规则，也不放行", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "live-approval-"));
    const f = fixture(root);
    const written = deferred<void>();
    const release = deferred<void>();
    try {
      await writeFile(path.join(root, "guide"), "demo", "utf8");
      const decision = f.ask();
      await Promise.resolve();
      const options = await f.preview();
      const write = fs.writeFile.bind(fs);
      const spy = vi.spyOn(fs, "writeFile").mockImplementation(async (...args: Parameters<typeof fs.writeFile>) => {
        const result = await write(...args);
        written.resolve();
        await release.promise;
        return result;
      });
      const saving = f.actions.respond("req", "allow", options);
      await written.promise;
      const done = vi.fn();
      const stop = vi.fn(() => f.controller.abort());
      const shutdown = shutdownPendingAsks(f.pending, stop).then(done);
      expect(stop).toHaveBeenCalledExactlyOnceWith("session");
      expect(f.controller.signal.aborted).toBe(true);
      await Promise.resolve();
      expect(done).not.toHaveBeenCalled();
      release.resolve();
      expect(await saving).toMatchObject({ ok: false, reasonCode: "expired" });
      await shutdown;
      spy.mockRestore();
      expect(await decision).toBe("deny");
      expect(f.publish).not.toHaveBeenCalled();
      expect(f.settle).toHaveBeenCalledExactlyOnceWith("allow");
      expect(await fs.readdir(path.join(root, ".innocence"))).toEqual([]);
    } finally {
      release.resolve();
      await shutdownPendingAsks(f.pending);
      await rm(root, { recursive: true, force: true });
    }
  });
});

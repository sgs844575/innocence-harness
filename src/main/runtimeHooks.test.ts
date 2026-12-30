import { describe, expect, it, vi } from "vitest";
import type { ContextUsageSnapshot } from "@innocenceharness/harness-context-meter";
import { IPC, type ChatCompletionMetadata, type ChatMessage } from "../shared/ipc";
import { beginObservedReply, endObservedReply } from "./automationReplyObserver";

const state = vi.hoisted(() => {
  const messages = new Map<string, ChatMessage>([
    ["assistant", { id: "assistant", role: "assistant", parts: [], createdAt: 1, streaming: true }],
  ]);
  return {
    messages,
    send: vi.fn(),
    updateMessage: vi.fn((_: string, messageId: string, patch: (message: ChatMessage) => void) => {
      patch(messages.get(messageId)!);
    }),
    updateContextUsage: vi.fn(),
  };
});

vi.mock("./sessions", () => ({
  updateMessage: state.updateMessage,
  updateContextUsage: state.updateContextUsage,
}));
vi.mock("./appWindow", () => ({
  getMainWindow: () => ({ isDestroyed: () => false, webContents: { send: state.send } }),
}));
vi.mock("./logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

import { createRuntimeHooks, cancelPendingAsks, QUESTION_AUTO_CONTINUE_TIMEOUT_MS, type PendingPermissionRegistry } from "./runtimeHooks";

describe("runtime completion bridge", () => {
  it.each(["success", "error", "aborted", "timeout", "unstable"] as const)("实况工具终态 %s 原样通知并保存", outcome => {
    const hooks = createRuntimeHooks(new Map());
    hooks.onTool("s", "assistant", {
      type: "toolResult", toolCallId: "same", invocationId: "once", durationMs: 5,
      content: "cancelled", outcome, isError: outcome !== "success",
    });
    const part = state.messages.get("assistant")!.parts.pop();
    expect(part).toMatchObject({ outcome, invocationId: "once", isError: outcome !== "success" });
    expect(state.send).toHaveBeenLastCalledWith(IPC.chatTool, { sessionId: "s", messageId: "assistant", part });
  });

  it.each(["instance", "", " invalid ", undefined])("权限原卡只携带真实有效的执行编号 %j", async invocationId => {
    const pending: PendingPermissionRegistry = new Map();
    const hooks = createRuntimeHooks(pending);
    const response = hooks.askPermission("s", "m", {
      requestId: "ask", call: {
        toolCallId: "model", toolName: "Write", invocationId,
        resource: { action: "write", kind: "path", scope: "x" }, args: { invocationId: "untrusted" },
      },
    });
    const event = pending.get("ask")!.event;
    const delivered = state.send.mock.calls.at(-1)!;
    pending.get("ask")!.finish("deny");
    await response;
    expect(delivered).toEqual([IPC.chatPermission, event]);
    if (invocationId === "instance") expect(event.invocationId).toBe(invocationId);
    else expect(event).not.toHaveProperty("invocationId");
  });

  it("keeps stored image references in live messages and events without inline bytes", () => {
    const hooks = createRuntimeHooks(new Map());
    const previewRef = { key: `sha256:${"1".repeat(64)}`, mediaType: "image/png", byteLength: 3 };
    hooks.onTool("s", "assistant", {
      type: "toolResult", toolCallId: "read", content: "image", durationMs: 1,
      previewRef, images: [{ mediaType: "image/png", data: "QUJD" }],
    });
    const part = state.messages.get("assistant")!.parts.pop();
    expect(part).toMatchObject({ type: "toolResult", previewRef });
    expect(part).not.toHaveProperty("images");
    expect(state.send).toHaveBeenLastCalledWith(IPC.chatTool, { sessionId: "s", messageId: "assistant", part });
  });

  it("cancels pending permission asks by session and resolves them as deny", async () => {
    const pending: PendingPermissionRegistry = new Map();
    const hooks = createRuntimeHooks(pending);
    const ask = {
      requestId: "p1",
      call: { toolName: "Write", args: {}, resource: { kind: "path", action: "write", scope: "x" } },
    } as never;
    const result = hooks.askPermission("session-a", "message", ask);
    expect(pending.get("p1")?.sessionId).toBe("session-a");
    cancelPendingAsks(pending, "session-a");
    await expect(result).resolves.toBe("deny");
    expect(pending).toHaveLength(0);
  });

  it("cancelling a stopped session denies the ask before a tool can execute", async () => {
    const pending: PendingPermissionRegistry = new Map();
    const hooks = createRuntimeHooks(pending);
    const ask = {
      requestId: "p-stop",
      call: { toolName: "Write", args: {}, resource: { kind: "path", action: "write", scope: "x" } },
    } as never;
    const decision = hooks.askPermission("stopped-session", "message", ask);
    cancelPendingAsks(pending, "stopped-session");
    let toolExecuted = false;
    if (await decision === "allow") toolExecuted = true;
    expect(toolExecuted).toBe(false);
  });
  it("keeps another session's pending permission unresolved when cancelling one session", async () => {
    const pending: PendingPermissionRegistry = new Map();
    const hooks = createRuntimeHooks(pending);
    const ask = (requestId: string) => ({
      requestId,
      call: { toolName: "Write", args: {}, resource: { kind: "path", action: "write", scope: requestId } },
    }) as never;
    const first = hooks.askPermission("session-a", "message", ask("a"));
    const second = hooks.askPermission("session-b", "message", ask("b"));
    cancelPendingAsks(pending, "session-a");
    await expect(first).resolves.toBe("deny");
    expect(pending.has("b")).toBe(true);
    cancelPendingAsks(pending, "session-b");
    await expect(second).resolves.toBe("deny");
  });

  it("settles only the cancelled child and removes the listener on ordinary settlement", async () => {
    const pending: PendingPermissionRegistry = new Map();
    const hooks = createRuntimeHooks(pending);
    const first = new AbortController();
    const second = new AbortController();
    const cleanup = vi.spyOn(second.signal, "removeEventListener");
    const ask = (requestId: string, signal: AbortSignal) => hooks.askPermission("parent", "turn", {
      requestId, signal, origin: { kind: "subagent", childId: requestId },
      call: { toolName: "Read", args: { path: "guide.md" }, resource: { kind: "path", action: "read", scope: "guide.md" } },
    });
    const a = ask("child-a", first.signal);
    const b = ask("child-b", second.signal);
    first.abort();
    expect([...pending.keys()]).toEqual(["child-b"]);
    await expect(a).resolves.toBe("deny");
    expect(pending.get("child-b")?.event).not.toHaveProperty("signal");
    pending.get("child-b")!.finish("allow");
    expect(cleanup).toHaveBeenCalledWith("abort", expect.any(Function));
    second.abort();
    await expect(b).resolves.toBe("allow");
    expect(pending.size).toBe(0);
    const calls = state.send.mock.calls.length;
    const expired = ask("child-expired", first.signal);
    expect(pending.size).toBe(0);
    expect(state.send.mock.calls).toHaveLength(calls);
    await expect(expired).resolves.toBe("deny");
  });

  it("binds an ask to the exact origin and settles it only once", async () => {
    const pending: PendingPermissionRegistry = new Map();
    const hooks = createRuntimeHooks(pending);
    const origin = { kind: "subagent" as const, childId: "child", routeId: "review", taskId: "task" };
    const call = { toolName: "Read", args: { path: "guide.md" }, resource: { kind: "path", action: "read", scope: "guide.md" }, origin };
    const decision = hooks.askPermission("parent", "turn", { requestId: "nested", call, origin });
    const request = pending.get("nested")!;
    expect(state.send).toHaveBeenCalledWith(IPC.chatPermission, expect.objectContaining({ origin, requestId: "nested" }));
    const note = "  只检查文档。\n不要写入。  ";
    request.finish("deny", note);
    request.finish("allow");
    await expect(decision).resolves.toEqual({ response: "deny", note });
    expect(state.send.mock.calls.filter(([channel, payload]) => channel === IPC.chatPermissionSettled && payload.requestId === "nested"))
      .toEqual([[IPC.chatPermissionSettled, { sessionId: "parent", requestId: "nested" }]]);
    expect(pending.size).toBe(0);
  });

  it("points only to the original denial note in the matching result without copying it", async () => {
    const pending: PendingPermissionRegistry = new Map();
    const hooks = createRuntimeHooks(pending);
    const note = "  核对范围。\n\nUser note:\n下一行  ";
    const ask = async (id: string) => {
      const decision = hooks.askPermission("s", "assistant", {
        requestId: id,
        call: { toolCallId: id, toolName: "Read", args: { path: "guide.md" }, resource: { kind: "path", action: "read", scope: "guide.md" } },
      });
      pending.get(id)!.finish("deny", note, "deniedNote");
      await decision;
    };
    const result = (id: string, content: string) => {
      hooks.onTool("s", "assistant", { type: "toolResult", toolCallId: id, content, isError: true, durationMs: 1 });
      return state.send.mock.calls.at(-1)?.[1].part;
    };
    const prefix = "Permission denied: ask\n\nUser note:\n";
    await ask("exact");
    await ask("aborted");
    expect(result("unrelated", prefix + note)).not.toHaveProperty("permissionNoteStart");
    expect(result("aborted", "aborted")).not.toHaveProperty("permissionNoteStart");
    const part = result("exact", prefix + note);
    expect(part).toMatchObject({ permissionSource: "deniedNote", permissionNoteStart: prefix.length });
    expect(JSON.stringify(part).split("核对范围")).toHaveLength(2);
    expect(result("exact", prefix + note)).not.toHaveProperty("permissionNoteStart");
    state.messages.get("assistant")!.parts = [];
  });

  it.each([["first", "second"], ["second", "first"]])("重号请求按调用实例附上预审、决定和附注，先完成 %s", async (first, second) => {
    const pending: PendingPermissionRegistry = new Map();
    const hooks = createRuntimeHooks(pending);
    const note = "only for the second request";
    const precheck = { decision: "ask", fallback: "undecided", reason: "second reason" } as const;
    const call = { toolName: "Read", args: {}, resource: { kind: "path", action: "read", scope: "guide.md" } };
    for (const invocationId of ["first", "second"]) {
      hooks.onTool("s", "assistant", { type: "toolCall", id: "same", toolName: "Read", args: {}, invocationId });
    }
    const answer = hooks.askPermission("s", "assistant", {
      requestId: "question", call: { ...call, toolCallId: "same", invocationId: "second", precheck },
    });
    pending.get("question")!.finish("deny", note, "deniedNote");
    await answer;
    hooks.onPermission!("s", "assistant", {
      type: "permission", id: "same", invocationId: "second", toolName: "Read",
      resolution: { via: "ask", decision: "deny", precheck },
    });
    hooks.onPermission!("s", "assistant", {
      type: "permission", id: "same", invocationId: "first", toolName: "Read",
      resolution: { via: "allowRule", decision: "allow", source: "project" },
    });
    const result = (invocationId?: string) => {
      hooks.onTool("s", "assistant", {
        type: "toolResult", toolCallId: "same", invocationId, content: "note " + note, isError: true, durationMs: 2,
      });
      return state.send.mock.calls.at(-1)?.[1].part;
    };
    expect(result("unknown")).not.toHaveProperty("permissionSource");
    expect(result()).not.toHaveProperty("precheck");
    const parts = new Map([first, second].map((id) => [id, result(id)]));
    expect(parts.get("first")).toMatchObject({ permissionSource: "projectAllow" });
    expect(parts.get("first")).not.toHaveProperty("precheck");
    expect(parts.get("first")).not.toHaveProperty("permissionNoteStart");
    expect(parts.get("second")).toMatchObject({ permissionSource: "deniedNote", precheck, permissionNoteStart: 5 });
    expect(result("second")).not.toHaveProperty("permissionSource");
    expect(JSON.stringify(state.messages.get("assistant"))).not.toContain("second reason");
    state.messages.get("assistant")!.parts = [];
  });

  it.each([["same", ""], ["same", " invalid "], ["", "valid"]])("显式无效编号不产生回执或占用旧回执，编号 %j、%j", (id, invocationId) => {
    const hooks = createRuntimeHooks(new Map());
    const receipt = () => hooks.onPermission!("s", "assistant", {
      type: "permission", id, invocationId, toolName: "Read",
      resolution: { decision: "deny", source: "project", via: "denyRule" },
    });
    const result = (key?: string) => {
      hooks.onTool("s", "assistant", { type: "toolResult", toolCallId: id, invocationId: key, content: "denied", durationMs: 1 });
      return state.send.mock.calls.at(-1)?.[1].part;
    };
    receipt();
    expect(result()).not.toHaveProperty("permissionSource");
    receipt();
    expect(result(invocationId)).not.toHaveProperty("permissionSource");
    state.messages.get("assistant")!.parts = [];
  });

  it("缺少实例编号且同名调用重叠时，不猜测回执归属，后续独立调用可恢复", () => {
    const hooks = createRuntimeHooks(new Map());
    const call = () => hooks.onTool("s", "assistant", { type: "toolCall", id: "legacy", toolName: "Read", args: {} });
    const resolve = () => hooks.onPermission!("s", "assistant", {
      type: "permission", id: "legacy", toolName: "Read",
      resolution: { via: "allowRule", decision: "allow", source: "project" },
    });
    const result = () => {
      hooks.onTool("s", "assistant", { type: "toolResult", toolCallId: "legacy", content: "ok", durationMs: 1 });
      return state.send.mock.calls.at(-1)?.[1].part;
    };
    call();
    resolve();
    call();
    expect(result()).not.toHaveProperty("permissionSource");
    resolve();
    expect(result()).not.toHaveProperty("permissionSource");
    call();
    resolve();
    expect(result()).toMatchObject({ permissionSource: "projectAllow" });
    state.messages.get("assistant")!.parts = [];
  });

  it("correlates only explicit project and session receipts with their own tool result", () => {
    const hooks = createRuntimeHooks(new Map());
    const receipt = (source: "project" | "plugin" | "session", id: string) => hooks.onPermission!("s", "assistant", {
      type: "permission", id, toolName: "Read", resolution: { decision: "allow", source, via: source === "session" ? "sessionGrant" : "allowRule" },
    });
    const result = (id: string) => {
      hooks.onTool("s", "assistant", { type: "toolResult", toolCallId: id, content: "ok", isError: false, durationMs: 1 });
      return state.send.mock.calls.at(-1)?.[1].part;
    };
    receipt("project", "p");
    receipt("plugin", "other");
    receipt("session", "s");
    expect(result("other")).not.toHaveProperty("permissionSource");
    expect(result("s")).toMatchObject({ permissionSource: "sessionGrant" });
    expect(result("p")).toMatchObject({ permissionSource: "projectAllow" });
    expect(result("p")).not.toHaveProperty("permissionSource");
    receipt("project", "same-id");
    hooks.onPermission!("s", "assistant", {
      type: "permission", id: "same-id", toolName: "Read", origin: { kind: "subagent", childId: "other" },
      resolution: { decision: "deny", via: "denyRule", source: "project" },
    });
    expect(result("same-id")).toMatchObject({ permissionSource: "projectAllow" });
    receipt("project", "stale");
    hooks.onCompleted("s", "assistant", { finishReason: "stop", aborted: false });
    expect(result("stale")).not.toHaveProperty("permissionSource");
    state.messages.get("assistant")!.parts = [];
  });

  it("运行时中止的自动化不把已输出的完成标记当成成功", () => {
    const hooks = createRuntimeHooks(new Map());
    beginObservedReply("assistant");
    hooks.onDelta("session", "assistant", "[loop-complete]");
    hooks.onCompleted("session", "assistant", { finishReason: "aborted", aborted: true });
    expect(endObservedReply("assistant")).toMatchObject({ text: "[loop-complete]", errored: true });
    state.messages.get("assistant")!.parts = [];
  });

  it("部分用量及不完整标记分别传递到消息和完成事件", () => {
    const hooks = createRuntimeHooks(new Map());
    const completion = {
      providerId: "p", modelId: "m", finishReason: "stop" as const, aborted: false,
      usageIncomplete: true, usage: { inputTokens: 500, cachedInputTokens: 250, outputTokens: 100 },
    };
    hooks.onCompleted("s", "assistant", completion);
    expect(state.messages.get("assistant")?.completion).toEqual(completion);
    expect(state.send).toHaveBeenLastCalledWith(IPC.chatDone, { sessionId: "s", messageId: "assistant", completion });
  });

  it("persists and emits the terminal completion supplied by a fatal model turn", () => {
    const completion: ChatCompletionMetadata = {
      providerId: "provider-safe",
      modelId: "model-safe",
      finishReason: "error",
      usage: { inputTokens: 3, outputTokens: 5, totalTokens: 8 },
      aborted: false,
      responseId: "resp_opaque",
    };
    const hooks = createRuntimeHooks(new Map());

    hooks.onCompleted("session", "assistant", completion);

    expect(state.messages.get("assistant")).toMatchObject({ streaming: false, completion });
    expect(state.send).toHaveBeenCalledWith(IPC.chatDone, {
      sessionId: "session",
      messageId: "assistant",
      completion,
    });
  });

  it("onContextUsage 更新 store 并广播 chat:context", () => {
    // runtime 在钩子前已富化（会话级 cache 累计 + contextWindow）；变量先
    // 落地以携带富化字段，避开字面量的多余属性检查。
    const enriched: ContextUsageSnapshot & { contextWindow?: number } = {
      inputTokens: 200,
      breakdown: { systemPrompt: 60, skills: 10, systemTools: 20, mcpTools: 10, messages: 90, other: 10 },
      cache: { inputTokens: 300, cachedInputTokens: 150, coverage: { version: 1, reported: 2, requests: 3 } },
      contextWindow: 1000,
    };
    const hooks = createRuntimeHooks(new Map());

    hooks.onContextUsage!("session", enriched);

    expect(state.updateContextUsage).toHaveBeenCalledWith("session", enriched);
    expect(state.send).toHaveBeenCalledWith(IPC.chatContextUsage, {
      sessionId: "session",
      snapshot: enriched,
    });
    enriched.cache.coverage!.reported = 99;
    expect(state.updateContextUsage.mock.calls.at(-1)?.[1].cache.coverage.reported).toBe(2);
  });

  it("内部请求覆盖存入会话，没有容量时不广播虚构读数", () => {
    const hooks = createRuntimeHooks(new Map());
    const snapshot: ContextUsageSnapshot = {
      cacheOnly: true, inputTokens: 0,
      breakdown: { systemPrompt: 0, skills: 0, systemTools: 0, mcpTools: 0, messages: 0, other: 0 },
      cache: { inputTokens: 0, cachedInputTokens: 0, coverage: { version: 1, reported: 0, requests: 1 } },
    };
    state.send.mockClear();
    hooks.onContextUsage!("without-capacity", snapshot);
    expect(state.updateContextUsage).toHaveBeenCalledWith("without-capacity", snapshot);
    expect(state.send).not.toHaveBeenCalled();
  });

  it("forwards turn events to the desktop-notify port on the same flow", () => {
    const notify = vi.fn();
    const hooks = createRuntimeHooks(new Map(), notify);
    const completion: ChatCompletionMetadata = {
      finishReason: "stop",
      aborted: false,
    };

    hooks.onCompleted("session", "assistant", completion);
    expect(notify).toHaveBeenCalledWith("completed", "session", { aborted: false });

    hooks.onError("session", "assistant", "boom");
    expect(notify).toHaveBeenCalledWith("failed", "session");

    const ask = {
      requestId: "p-notify",
      call: { toolName: "Write", args: {}, resource: { kind: "path", action: "write", scope: "x" } },
    } as never;
    void hooks.askPermission("session", "assistant", ask);
    expect(notify).toHaveBeenCalledWith("permission", "session");
  });

  it("runs without a notify port (settings surface unwired)", () => {
    const hooks = createRuntimeHooks(new Map());
    const completion: ChatCompletionMetadata = { finishReason: "stop", aborted: true };
    expect(() => hooks.onCompleted("session", "assistant", completion)).not.toThrow();
  });
});

describe("permission ask timeout (questionAutoContinue)", () => {
  const ask = (requestId: string) => ({
    requestId,
    call: { toolName: "Write", args: {}, resource: { kind: "path", action: "write", scope: requestId } },
  }) as never;

  it("auto-continue on: an unanswered ask auto-declines after 5 minutes", async () => {
    vi.useFakeTimers();
    try {
      const pending: PendingPermissionRegistry = new Map();
      const hooks = createRuntimeHooks(pending, undefined, () => true);
      const result = hooks.askPermission("session", "message", ask("p-auto"));
      expect(pending.has("p-auto")).toBe(true);
      // 4:59 仍在等待；到 5:00 自动按拒绝落定，登记清除。
      await vi.advanceTimersByTimeAsync(QUESTION_AUTO_CONTINUE_TIMEOUT_MS - 1);
      expect(pending.has("p-auto")).toBe(true);
      await vi.advanceTimersByTimeAsync(1);
      await expect(result).resolves.toBe("deny");
      expect(pending.size).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("auto-continue off: no timer is armed — the ask waits for the human forever", async () => {
    vi.useFakeTimers();
    try {
      const pending: PendingPermissionRegistry = new Map();
      const hooks = createRuntimeHooks(pending, undefined, () => false);
      const result = hooks.askPermission("session", "message", ask("p-wait"));
      // 一小时也不自动落定（取代旧的固定 10 分钟兜底）。
      await vi.advanceTimersByTimeAsync(60 * 60 * 1000);
      expect(pending.has("p-wait")).toBe(true);
      pending.get("p-wait")!.finish("allow");
      await expect(result).resolves.toBe("allow");
      expect(pending.size).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("absent getter defaults to waiting forever", async () => {
    vi.useFakeTimers();
    try {
      const pending: PendingPermissionRegistry = new Map();
      const hooks = createRuntimeHooks(pending);
      const result = hooks.askPermission("session", "message", ask("p-default"));
      await vi.advanceTimersByTimeAsync(60 * 60 * 1000);
      expect(pending.has("p-default")).toBe(true);
      pending.get("p-default")!.finish("deny");
      await expect(result).resolves.toBe("deny");
    } finally {
      vi.useRealTimers();
    }
  });

  it("cancelPendingAsks still settles an auto-continue ask as deny before the timer", async () => {
    vi.useFakeTimers();
    try {
      const pending: PendingPermissionRegistry = new Map();
      const hooks = createRuntimeHooks(pending, undefined, () => true);
      const result = hooks.askPermission("session", "message", ask("p-cancel"));
      cancelPendingAsks(pending, "session");
      await expect(result).resolves.toBe("deny");
      // 定时器已随 finish 清除：推进时间不会二次落定或抛错。
      await vi.advanceTimersByTimeAsync(QUESTION_AUTO_CONTINUE_TIMEOUT_MS + 1);
      expect(pending.size).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});


it("尚未投递的发送失败由恢复清单展示，不向当前真实回合发布错误或清理状态", () => {
  const notify = vi.fn();
  const hooks = createRuntimeHooks(new Map(), notify, undefined, undefined, (id, reply) => id === "s" && reply === "assistant");
  state.send.mockClear();
  state.updateMessage.mockClear();
  hooks.onError("s", "assistant", "unsent");
  expect(state.send).not.toHaveBeenCalled();
  expect(state.updateMessage).not.toHaveBeenCalled();
  expect(notify).not.toHaveBeenCalled();
  hooks.onError("other", "assistant", "failure");
  expect(notify).toHaveBeenCalledWith("failed", "other");
});

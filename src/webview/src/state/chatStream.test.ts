import { describe, expect, it } from "vitest";
import type { ChatAutomationStartedEvent, ChatContextUsageSnapshot, ChatPermissionEvent, ChatQuestionEvent, ToolCallPart } from "../../../shared/ipc";
import { initialChatStreamState, reduceChatStream } from "./chatStream";

const toolCall: ToolCallPart = { type: "toolCall", id: "tc1", toolName: "Edit", args: { file_path: "a.ts" } };

function permissionEvent(requestId: string): ChatPermissionEvent {
  return {
    sessionId: "s1",
    messageId: "m1",
    requestId,
    toolName: "Read",
    args: { path: "docs/guide.md" },
    resource: { kind: "path", action: "read", scope: "docs/guide.md" },
  };
}

describe("手动自动化插入消息", () => {
  it.each(["subagent", "teammate", "background"] as const)("父轮结束不能撤销仍在等待的 %s 原卡", kind => {
    const origin = { kind };
    const request = { ...permissionEvent("pending"), origin };
    const question = { ...request, requestId: "question", questions: [] };
    let state = reduceChatStream(initialChatStreamState, { type: "permission", event: request });
    state = reduceChatStream(state, { type: "question", event: question });
    state = reduceChatStream(state, { type: "done", messageId: request.messageId });
    expect(state.permission).toBe(request);
    expect(state.question).toBe(question);
  });

  it.each(["done", "error"] as const)("其他轮 %s 仅移除自己的卡和附注，保留正在运行的轮次", type => {
    let state = reduceChatStream(initialChatStreamState, { type: "delta", messageId: "active", delta: "Reply", at: 1 });
    state = reduceChatStream(state, { type: "permission", event: permissionEvent("old") });
    state = reduceChatStream(state, { type: "permission", event: { ...permissionEvent("live"), messageId: "active" } });
    state = reduceChatStream(state, { type: "permission-note", requestId: "live", note: "keep" });
    state = reduceChatStream(state, { type: "question", event: {
      sessionId: "s1", messageId: "active", requestId: "q", toolName: "ask_user", questions: [],
    } });
    const after = reduceChatStream(state, { type, messageId: "m1", error: "failed" });
    expect(after.pendingPermissions.map(card => card.requestId)).toEqual(["live"]);
    expect(after.permissionNotes).toEqual({ live: "keep" });
    expect(after.question?.requestId).toBe("q");
    expect(after.streaming).toBe(true);
  });

  const event: ChatAutomationStartedEvent = {
    sessionId: "s1", index: 1,
    prompt: { id: "auto-u", role: "user", parts: [{ type: "text", text: "Check status." }], createdAt: 2 },
    assistant: { id: "auto-a", role: "assistant", parts: [], createdAt: 3, streaming: true },
  };
  const started = { type: "automation-started" as const, event };
  const prior = { id: "prior", role: "assistant" as const, parts: [], createdAt: 1 };
  const queued = { ...event.prompt, id: "queued", parts: [{ type: "text" as const, text: "Next." }] };

  it("手动任务后排队的人工回复首次到达时，仍跟随各自的提问", () => {
    const last = { ...queued, id: "last" };
    const messageOrder = ["auto-u", "auto-a", "queued", "queued-reply", "last", "last-reply"];
    const state = reduceChatStream(initialChatStreamState, { type: "load", messages: [queued, last] });
    const pending = reduceChatStream(state, { ...started, event: { ...event, index: 0, messageOrder } });
    const first = reduceChatStream(pending, { type: "delta", messageId: "queued-reply", delta: "ok", at: 1 });
    expect(first.messages.map((message) => message.id)).toEqual(messageOrder.slice(0, -1));
    const next = reduceChatStream(first, { type: "thinking", messageId: "last-reply", delta: "ok", at: 2 });
    expect(next.messages.map((message) => message.id)).toEqual(messageOrder);
  });

  it("前台首个增量晚于后续排队消息时，按宿主顺序还原已有消息，不创建未到达的占位", () => {
    const first = { ...queued, id: "first" };
    const draft = { ...queued, id: "local" };
    let state = reduceChatStream(initialChatStreamState, { type: "load", messages: [] });
    state = reduceChatStream(state, { type: "send-local", message: first });
    state = reduceChatStream(state, { type: "send-local", message: queued });
    state = reduceChatStream(state, { type: "delta", messageId: "first-reply", delta: "Finished.", at: 1 });
    state = reduceChatStream(state, { type: "done", messageId: "first-reply" });
    state = reduceChatStream(state, { type: "send-local", message: draft });
    const messageOrder = ["first", "first-reply", "auto-u", "auto-a", "queued", "queued-reply"];
    const next = reduceChatStream(state, { ...started, event: { ...event, index: 2, messageOrder } });
    expect(next.messages.map((message) => message.id)).toEqual([...messageOrder.slice(0, -1), "local"]);
    expect(next.messages[1]?.parts).toEqual([{ type: "text", text: "Finished." }]);
    expect(next.messages[4]).toBe(queued);
    expect(next.messages[5]).toBe(draft);
  });

  it("按宿主位置插入，不覆盖后续乐观发送、审批和草稿", () => {
    let state = reduceChatStream(initialChatStreamState, { type: "load", messages: [prior] });
    state = reduceChatStream(state, { type: "send-local", message: queued });
    state = reduceChatStream(state, { type: "permission", event: permissionEvent("pending") });
    state = reduceChatStream(state, { type: "permission-note", requestId: "pending", note: "draft" });
    const next = reduceChatStream(state, started);
    expect(next.messages).toEqual([prior, event.prompt, event.assistant, queued]);
    expect(next.permission?.requestId).toBe("pending");
    expect(next.permissionNotes).toEqual({ pending: "draft" });
    expect(next.streaming).toBe(true);
    expect(state.messages).toEqual([prior, queued]);
  });

  it("尚无排队占位时贴到末尾，重放不会覆盖已有增量或重新启动结束的消息", () => {
    let state = reduceChatStream(initialChatStreamState, { type: "load", messages: [prior] });
    state = reduceChatStream(state, { ...started, event: { ...event, index: 20 } });
    expect(state.messages).toEqual([prior, event.prompt, event.assistant]);
    state = reduceChatStream(state, { type: "delta", messageId: "auto-a", delta: "Done.", at: 4 });
    expect(reduceChatStream(state, started)).toBe(state);
    state = reduceChatStream(state, { type: "done", messageId: "auto-a", completion: { finishReason: "stop", aborted: false } });
    expect(reduceChatStream(state, started)).toBe(state);
    expect(state.streaming).toBe(false);
    expect(state.messages[2]?.parts).toEqual([{ type: "text", text: "Done." }]);
  });

  it("只有助手增量或本地提示已存在时，补齐缺少的一条并保留原内容", () => {
    const reply = reduceChatStream(initialChatStreamState, { type: "delta", messageId: "auto-a", delta: "Started.", at: 5 });
    expect(reduceChatStream(reply, started).messages).toEqual([event.prompt, reply.messages[0]]);
    const prompt = { ...queued, id: event.prompt.id };
    const local = reduceChatStream(initialChatStreamState, { type: "send-local", message: prompt });
    expect(reduceChatStream(local, started).messages).toEqual([prompt, event.assistant]);
  });

  it("回读包含已完成的本轮及另一条排队输入，旧占位不覆盖完成记录", () => {
    const state = reduceChatStream(initialChatStreamState, started);
    const completed = { ...event.assistant, streaming: false, completion: { finishReason: "stop" as const, aborted: false } };
    const loaded = [prior, event.prompt, completed, queued];
    const next = reduceChatStream(state, { type: "load-history", messages: loaded });
    expect(next.messages).toEqual(loaded);
    expect(next.streaming).toBe(false);
    expect(reduceChatStream(next, started)).toBe(next);
  });

  it("历史加载期间连续运行两条任务，按完整历史的位置插在后续输入之前", () => {
    let state = reduceChatStream(initialChatStreamState, { type: "send-local", message: queued });
    state = reduceChatStream(state, started);
    state = reduceChatStream(state, { type: "done", messageId: event.assistant.id });
    const second = { ...event, index: 3, prompt: { ...event.prompt, id: "u2" }, assistant: { ...event.assistant, id: "a2" } };
    state = reduceChatStream(state, { type: "automation-started", event: second });
    state = reduceChatStream(state, { type: "load-history", messages: [prior] });
    expect(state.messages.map((message) => message.id)).toEqual(["prior", "auto-u", "auto-a", "u2", "a2", "queued"]);
    expect(state.messages[2]?.streaming).toBe(false);
    expect(state.streaming).toBe(true);
  });
});

describe("reduceChatStream", () => {
  it("切回仍有助手占位的会话保持运行保护，结束后才允许分叉", () => {
    const restored = reduceChatStream(initialChatStreamState, {
      type: "load",
      messages: [
        { id: "u1", role: "user", parts: [], createdAt: 1 },
        { id: "a1", role: "assistant", streaming: true, parts: [], createdAt: 2 },
      ],
    });
    expect(restored.streaming).toBe(true);
    expect(reduceChatStream(restored, { type: "done", messageId: "a1" }).streaming).toBe(false);
    expect(reduceChatStream(restored, { type: "load", messages: [] }).streaming).toBe(false);
  });
  it("delta 到达时创建助手消息并追加文本", () => {
    let state = reduceChatStream(initialChatStreamState, { type: "delta", messageId: "m1", delta: "你好", at: 1 });
    state = reduceChatStream(state, { type: "delta", messageId: "m1", delta: "，世界", at: 2 });
    expect(state.messages).toHaveLength(1);
    expect(state.messages[0]).toMatchObject({ id: "m1", role: "assistant", streaming: true });
    expect(state.messages[0]!.parts).toEqual([{ type: "text", text: "你好，世界" }]);
    expect(state.streaming).toBe(true);
  });

  it("thinking 增量并入末尾 thinking part", () => {
    let state = reduceChatStream(initialChatStreamState, { type: "thinking", messageId: "m1", delta: "先", at: 1 });
    state = reduceChatStream(state, { type: "thinking", messageId: "m1", delta: "想想", at: 2 });
    state = reduceChatStream(state, { type: "delta", messageId: "m1", delta: "正文", at: 3 });
    expect(state.messages[0]!.parts).toEqual([
      { type: "thinking", text: "先想想" },
      { type: "text", text: "正文" },
    ]);
  });

  it("tool 事件按序追加 part；done 落定 completion 并结束流式", () => {
    let state = reduceChatStream(initialChatStreamState, { type: "tool", messageId: "m1", part: toolCall, at: 1 });
    state = reduceChatStream(state, {
      type: "tool",
      messageId: "m1",
      part: { type: "toolResult", toolCallId: "tc1", content: "ok", isError: false },
      at: 2,
    });
    expect(state.messages[0]!.parts).toHaveLength(2);
    state = reduceChatStream(state, {
      type: "done",
      messageId: "m1",
      completion: { finishReason: "stop", aborted: false, modelId: "m" },
    });
    expect(state.streaming).toBe(false);
    expect(state.messages[0]!.streaming).toBe(false);
    expect(state.messages[0]!.completion?.finishReason).toBe("stop");
  });

  it("error 结束流式并追加错误文本", () => {
    let state = reduceChatStream(initialChatStreamState, { type: "delta", messageId: "m1", delta: "半截", at: 1 });
    state = reduceChatStream(state, { type: "error", messageId: "m1", error: "boom" });
    expect(state.streaming).toBe(false);
    expect(state.messages[0]!.streaming).toBe(false);
    expect(state.messages[0]!.parts[0]).toMatchObject({ type: "text" });
    expect((state.messages[0]!.parts[0] as { text: string }).text).toContain("boom");
  });

  it("send-local 追加用户消息并进入流式；permission 事件置位/清除", () => {
    let state = reduceChatStream(initialChatStreamState, {
      type: "send-local",
      message: { id: "u1", role: "user", parts: [{ type: "text", text: "hi" }], createdAt: 1 },
    });
    expect(state.messages[0]!.role).toBe("user");
    expect(state.streaming).toBe(true);
    const event = {
      sessionId: "s1",
      messageId: "m1",
      requestId: "r1",
      toolName: "Edit",
      args: {},
      resource: { kind: "path", action: "write", scope: "a.ts" },
    } as const;
    state = reduceChatStream(state, { type: "permission", event });
    expect(state.permission?.requestId).toBe("r1");
    expect(state.pendingPermissions.map((request) => request.requestId)).toEqual(["r1"]);
    state = reduceChatStream(state, { type: "permission-clear" });
    expect(state.permission).toBeNull();
    expect(state.pendingPermissions).toEqual([]);
  });

  it("permission 请求按 requestId 去重并保留多个待处理请求", () => {
    const first = permissionEvent("r1");
    const second = permissionEvent("r2");
    let state = reduceChatStream(initialChatStreamState, { type: "permission", event: first });
    state = reduceChatStream(state, { type: "permission", event: second });
    state = reduceChatStream(state, { type: "permission", event: { ...first, toolName: "Edit" } });
    expect(state.pendingPermissions.map((request) => request.requestId)).toEqual(["r1", "r2"]);
    expect(state.pendingPermissions[0]?.toolName).toBe("Read");
    expect(state.permission?.requestId).toBe("r1");
  });

  it("permission-settled 只清除同一会话的匹配请求并推进当前卡", () => {
    const first = permissionEvent("r1");
    const second = permissionEvent("r2");
    let state = reduceChatStream(initialChatStreamState, { type: "permission", event: first });
    state = reduceChatStream(state, { type: "permission", event: second });
    state = reduceChatStream(state, { type: "permission-note", requestId: "r1", note: "第一条附注" });
    state = reduceChatStream(state, { type: "permission-note", requestId: "r2", note: "第二条附注" });
    state = reduceChatStream(state, { type: "permission-denial-open", requestId: "r1", open: true });

    state = reduceChatStream(state, { type: "permission-settled", sessionId: "other", requestId: "r1" });
    expect(state.pendingPermissions.map((request) => request.requestId)).toEqual(["r1", "r2"]);
    state = reduceChatStream(state, { type: "permission-settled", sessionId: "s1", requestId: "r1" });
    expect(state.pendingPermissions.map((request) => request.requestId)).toEqual(["r2"]);
    expect(state.permission?.requestId).toBe("r2");
    expect(state.permissionNotes).toEqual({ r2: "第二条附注" });
    expect(state.permissionDenialOpen).toEqual({});
    state = reduceChatStream(state, { type: "permission-settled", sessionId: "s1", requestId: "r2" });
    expect(state.pendingPermissions).toEqual([]);
    expect(state.permission).toBeNull();
    expect(state.permissionNotes).toEqual({});
  });

  it("permission-rehydrate 仅恢复仍有效的请求并保留同请求附注和拒绝编辑状态", () => {
    const first = permissionEvent("r1");
    const second = permissionEvent("r2");
    let state = reduceChatStream(initialChatStreamState, { type: "permission", event: first });
    state = reduceChatStream(state, { type: "permission", event: second });
    state = reduceChatStream(state, { type: "permission-note", requestId: "r1", note: "旧请求" });
    state = reduceChatStream(state, { type: "permission-note", requestId: "r2", note: "  保留原文\n第二行  " });
    state = reduceChatStream(state, { type: "permission-denial-open", requestId: "r1", open: true });
    state = reduceChatStream(state, { type: "permission-denial-open", requestId: "r2", open: true });

    state = reduceChatStream(state, { type: "permission-rehydrate", sessionId: "s1", events: [second] });
    expect(state.pendingPermissions).toEqual([second]);
    expect(state.permission?.requestId).toBe("r2");
    expect(state.permissionNotes).toEqual({ r2: "  保留原文\n第二行  " });
    expect(state.permissionDenialOpen).toEqual({ r2: true });
  });

  it("未知请求的附注和编辑状态不会创建草稿", () => {
    const state = reduceChatStream(initialChatStreamState, { type: "permission-note", requestId: "missing", note: "x" });
    const opened = reduceChatStream(state, { type: "permission-denial-open", requestId: "missing", open: true });
    expect(opened.permissionNotes).toEqual({});
    expect(opened.permissionDenialOpen).toEqual({});
  });

  it("会话重置和回复终止清空待处理权限，未知的发送失败保留当前审批及草稿", () => {
    const event = permissionEvent("r1");
    const withPermission = (): ReturnType<typeof reduceChatStream> => {
      let state = reduceChatStream(initialChatStreamState, { type: "permission", event });
      state = reduceChatStream(state, { type: "permission-note", requestId: "r1", note: "草稿" });
      return reduceChatStream(state, { type: "permission-denial-open", requestId: "r1", open: true });
    };
    const active = withPermission();
    expect(reduceChatStream(active, { type: "send-failed", messageId: "u1" })).toBe(active);
    expect(active.permissionNotes.r1).toBe("草稿");
    const cleared = [
      reduceChatStream(withPermission(), { type: "load", messages: [] }),
      reduceChatStream(withPermission(), { type: "reset" }),
      reduceChatStream(withPermission(), { type: "done", messageId: "m1" }),
      reduceChatStream(withPermission(), { type: "error", messageId: "m1", error: "boom" }),
    ];
    for (const state of cleared) {
      expect(state.pendingPermissions).toEqual([]);
      expect(state.permission).toBeNull();
      expect(state.permissionNotes).toEqual({});
      expect(state.permissionDenialOpen).toEqual({});
    }
  });

  it("question 事件置位/清除询问卡；load/reset 一并清空", () => {
    const event: ChatQuestionEvent = {
      sessionId: "s1",
      messageId: "m1",
      requestId: "q1",
      toolName: "ask_user",
      questions: [{ question: "选哪个？", options: [{ label: "A" }, { label: "B" }] }],
    };
    let state = reduceChatStream(initialChatStreamState, { type: "question", event });
    expect(state.question?.requestId).toBe("q1");
    expect(state.question?.questions[0]?.options).toHaveLength(2);
    state = reduceChatStream(state, { type: "question-clear" });
    expect(state.question).toBeNull();
    // load（切会话回读）同样清掉挂起卡，避免残留到下一会话。
    state = reduceChatStream(state, { type: "question", event });
    state = reduceChatStream(state, { type: "load", messages: [] });
    expect(state.question).toBeNull();
    state = reduceChatStream(state, { type: "question", event });
    state = reduceChatStream(state, { type: "reset" });
    expect(state.question).toBeNull();
  });

  it("question-settled 仅清匹配当前卡的落定；done/error 兜底清权限与询问卡", () => {
    const event: ChatQuestionEvent = {
      sessionId: "s1",
      messageId: "m1",
      requestId: "q1",
      toolName: "ask_user",
      questions: [{ question: "选哪个？", options: [{ label: "A" }] }],
    };
    let state = reduceChatStream(initialChatStreamState, { type: "question", event });
    // 他人/迟到的落定不清当前卡。
    state = reduceChatStream(state, { type: "question-settled", requestId: "other" });
    expect(state.question?.requestId).toBe("q1");
    state = reduceChatStream(state, { type: "question-settled", requestId: "q1" });
    expect(state.question).toBeNull();
    // done/error 兜底：停止/超时路径下未经渲染层落定的卡不残留。
    state = reduceChatStream(state, { type: "question", event });
    state = reduceChatStream(state, {
      type: "permission",
      event: {
        sessionId: "s1",
        messageId: "m1",
        requestId: "r1",
        toolName: "Edit",
        args: {},
        resource: { kind: "path", action: "write", scope: "a.ts" },
      },
    });
    state = reduceChatStream(state, { type: "done", messageId: "m1" });
    expect(state.question).toBeNull();
    expect(state.permission).toBeNull();
    state = reduceChatStream(initialChatStreamState, { type: "question", event });
    state = reduceChatStream(state, { type: "error", messageId: "m1", error: "boom" });
    expect(state.question).toBeNull();
  });

  it("resend-local 截断被编辑消息起的全部消息并换成新用户消息", () => {
    let state = initialChatStreamState;
    state = reduceChatStream(state, {
      type: "send-local",
      message: { id: "u1", role: "user", parts: [{ type: "text", text: "第一问" }], createdAt: 1 },
    });
    state = reduceChatStream(state, { type: "delta", messageId: "a1", delta: "第一答", at: 2 });
    state = reduceChatStream(state, {
      type: "send-local",
      message: { id: "u2", role: "user", parts: [{ type: "text", text: "要编辑的问" }], createdAt: 3 },
    });
    state = reduceChatStream(state, { type: "delta", messageId: "a2", delta: "第二答", at: 4 });
    state = reduceChatStream(state, {
      type: "resend-local",
      messageId: "u2",
      message: { id: "u3", role: "user", parts: [{ type: "text", text: "改后的问" }], createdAt: 5 },
    });
    expect(state.messages.map((m) => m.id)).toEqual(["u1", "a1", "u3"]);
    expect(state.streaming).toBe(true);
  });

  it("resend-local 未知消息 id 时退化为普通追加", () => {
    let state = reduceChatStream(initialChatStreamState, {
      type: "send-local",
      message: { id: "u1", role: "user", parts: [{ type: "text", text: "第一问" }], createdAt: 1 },
    });
    state = reduceChatStream(state, {
      type: "resend-local",
      messageId: "missing",
      message: { id: "u2", role: "user", parts: [{ type: "text", text: "新问" }], createdAt: 2 },
    });
    expect(state.messages.map((m) => m.id)).toEqual(["u1", "u2"]);
  });

  it("context-usage action 更新快照；reset 清空", () => {
    const snap: ChatContextUsageSnapshot = {
      inputTokens: 200,
      breakdown: { systemPrompt: 60, skills: 10, systemTools: 20, mcpTools: 10, messages: 90, other: 10 },
      cache: { inputTokens: 300, cachedInputTokens: 150 },
      contextWindow: 1000,
    };
    let state = reduceChatStream(initialChatStreamState, { type: "context-usage", snapshot: snap });
    expect(state.contextUsage).toEqual(snap);
    state = reduceChatStream(state, { type: "reset" });
    expect(state.contextUsage).toBeNull();
  });
});

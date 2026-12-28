// Session fork (M1 会话 fork, 存储编排半边): prefix slicing at a user
// message, transcript seeding through the EXISTING hydration path, index
// lineage — all against a temp dir, no electron.
import fsp from "node:fs/promises";
import fs, { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  appendMessage,
  createSession,
  forkSession,
  initSessionStore,
  listMessages,
  listSessions,
  truncateMessagesFrom,
} from "./sessions";
import { summarizeSessionUsage } from "./sessionUsage";
import { decodeTranscript, estimateSessionCost, persistTurn, type ProviderProfile } from "@innocenceharness/harness-electron";
import { sessionFileInTree, sessionsRoot } from "./sessionFiles";
import type { ChatMessage, Session } from "../shared/ipc";
import { messageText } from "../shared/ipc";

const profileWithRates: ProviderProfile[] = [{
  id: "p",
  name: "Profile",
  kind: "openai",
  apiKey: "",
  baseURL: "",
  enabled: true,
  models: [{ id: "m", source: "manual", priceInput: 4, priceCachedInput: 1, priceOutput: 10 }],
}];

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "ic-session-fork-"));
  initSessionStore(dir);
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

/** 分叉会话在 sessions 日期树里的主转录路径。 */
function forkFile(fork: Session): string {
  return sessionFileInTree(sessionsRoot(dir), fork.id, fork.createdAt);
}

function user(id: string, text: string): ChatMessage {
  return { id, role: "user", parts: [{ type: "text", text }], createdAt: 1 };
}

function assistant(id: string, text: string): ChatMessage {
  return { id, role: "assistant", parts: [{ type: "text", text }], createdAt: 2 };
}

function seededParent(): string {
  const parent = createSession({ title: "父会话", workspaceRoot: "D:/proj" });
  appendMessage(parent.id, user("u1", "第一问"));
  appendMessage(parent.id, assistant("a1", "第一答"));
  appendMessage(parent.id, user("u2", "第二问"));
  appendMessage(parent.id, assistant("a2", "第二答"));
  return parent.id;
}

/** 通过真实转录持久化入口写入已完成轮次，供重启与计费联调。 */
async function hydratePersistedTurns(sessionId: string): Promise<void> {
  initSessionStore(dir);
  listMessages(sessionId);
}

async function persistCompletedTurn(
  sessionId: string,
  messages: readonly ChatMessage[],
  usage: { inputTokens: number; outputTokens: number; totalTokens: number },
): Promise<void> {
  await persistTurn(
    { fileFor: (id) => sessionFileInTree(sessionsRoot(dir), id, listSessions().find((session) => session.id === id)!.createdAt), log: () => {} },
    {
      sessionId,
      turnId: `turn-${messages[0]!.id}`,
      routeId: "main",
      messages: messages.map((message) => ({
        role: message.role,
        parts: message.parts.map((part) => part.type === "text" || part.type === "thinking"
          ? part
          : part.type === "toolCall"
            ? { type: "toolCall" as const, id: part.id, toolName: part.toolName, args: part.args }
            : part.type === "attachment"
              ? { type: "attachment" as const, name: part.name, source: part.source, representations: part.representations }
              : { type: "toolResult" as const, toolCallId: part.toolCallId, content: part.content, isError: part.isError }),
      })),
      completion: { providerId: "p", modelId: "m", finishReason: "stop", aborted: false, usage },
    },
  );
}

describe("session fork store (M1)", () => {
  it("forks the whole history when no cut message is given", async () => {
    const parentId = seededParent();
    const fork = await forkSession(parentId);
    expect(fork).toBeDefined();
    expect(fork!.title).toBe("父会话 · 分叉");
    expect(fork!.workspaceRoot).toBe("D:/proj");
    expect(fork!.forkedFrom).toEqual({ sessionId: parentId });
    expect(listMessages(fork!.id).map((m) => messageText(m.parts))).toEqual([
      "第一问",
      "第一答",
      "第二问",
      "第二答",
    ]);
  });

  it("cuts inclusively at a user message and drops the following assistant reply", async () => {
    const parentId = seededParent();
    const fork = await forkSession(parentId, { upToMessageId: "u2" });
    expect(fork).toBeDefined();
    expect(fork!.forkedFrom).toEqual({ sessionId: parentId, messageId: "u2" });
    expect(listMessages(fork!.id).map((m) => messageText(m.parts))).toEqual([
      "第一问",
      "第一答",
      "第二问",
    ]);
  });

  it("rejects unknown ids and assistant ids as cut points", async () => {
    const parentId = seededParent();
    expect(await forkSession(parentId, { upToMessageId: "missing" })).toBeUndefined();
    expect(await forkSession(parentId, { upToMessageId: "a1" })).toBeUndefined();
    expect(await forkSession("no-such-session")).toBeUndefined();
  });

  it("writes a seed transcript file the hydration path replays", async () => {
    const parentId = seededParent();
    const fork = await forkSession(parentId, { upToMessageId: "u1" });
    const file = forkFile(fork!);
    expect(existsSync(file)).toBe(true);
    const raw = readFileSync(file, "utf8");
    expect(raw).toContain("第一问");
    expect(raw).not.toContain("第二问");
    // 重启（索引重建 + 懒 hydration）后分叉内容仍在。
    initSessionStore(dir);
    expect(listMessages(fork!.id).map((m) => messageText(m.parts))).toEqual(["第一问"]);
  });

  it("records fork lineage in the index and survives restart", async () => {
    const parentId = seededParent();
    const fork = await forkSession(parentId, { upToMessageId: "u2" });
    initSessionStore(dir);
    const restored = fork;
    expect(restored).toBeDefined();
    const index = JSON.parse(readFileSync(path.join(dir, "sessions.json"), "utf8")) as Array<{
      id: string;
      forkedFrom?: { sessionId: string; messageId?: string };
    }>;
    const entry = index.find((e) => e.id === fork!.id);
    expect(entry?.forkedFrom).toEqual({ sessionId: parentId, messageId: "u2" });
  });

  it("whole-history fork drops a trailing streaming partial", async () => {
    const parent = createSession({ title: "流式中" });
    appendMessage(parent.id, user("u1", "问"));
    appendMessage(parent.id, { ...assistant("a1", "写到一半"), streaming: true });
    const fork = await forkSession(parent.id);
    expect(listMessages(fork!.id).map((m) => messageText(m.parts))).toEqual(["问"]);
  });

  it("seed row replays through the runtime transcript decoder too", async () => {
    const { decodeTranscript } = await import("@innocenceharness/harness-electron");
    const parentId = seededParent();
    const fork = await forkSession(parentId, { upToMessageId: "u2" });
    const raw = readFileSync(forkFile(fork!), "utf8");
    const decoded = decodeTranscript(raw);
    expect(decoded.history.map((m) => m.role)).toEqual(["user", "assistant", "user"]);
    // 种子行 + 自描述 session-meta 行（分叉创建即落盘）。
    expect(decoded.validRecords).toBe(2);
    expect(decoded.meta?.id).toBe(fork!.id);
    expect(decoded.meta?.forkedFrom).toEqual({ sessionId: parentId, messageId: "u2" });
  });

  it("forking an empty session yields an empty fork with only a self-describing meta file", async () => {
    const parent = createSession({ title: "空" });
    const fork = await forkSession(parent.id);
    expect(fork).toBeDefined();
    expect(listMessages(fork!.id)).toEqual([]);
    // 空分叉无轮行，但创建即自描述（meta-only 文件 = 从未聊过，非损坏）。
    const file = forkFile(fork!);
    expect(existsSync(file)).toBe(true);
    const { decodeTranscript } = await import("@innocenceharness/harness-electron");
    const decoded = decodeTranscript(readFileSync(file, "utf8"));
    expect(decoded.meta?.id).toBe(fork!.id);
    expect(decoded.history).toEqual([]);
  });

  it("fork of a fork chains lineage to its own parent", async () => {
    const parentId = seededParent();
    const first = await forkSession(parentId, { upToMessageId: "u2" });
    appendMessage(first!.id, user("u3", "分叉后新问"));
    appendMessage(first!.id, assistant("a3", "分叉后新答"));
    const second = await forkSession(first!.id, { upToMessageId: "u3" });
    expect(second).toBeDefined();
    expect(second!.forkedFrom).toEqual({ sessionId: first!.id, messageId: "u3" });
    expect(listMessages(second!.id).map((m) => messageText(m.parts))).toEqual([
      "第一问",
      "第一答",
      "第二问",
      "分叉后新问",
    ]);
  });

  it("keeps a direct fork parent separate from an indirect ancestor", async () => {
    const parentId = seededParent();
    const first = await forkSession(parentId, { upToMessageId: "u2" });
    appendMessage(first!.id, user("u3", "分叉后新问"));
    appendMessage(first!.id, assistant("a3", "分叉后新答"));
    const second = await forkSession(first!.id, { upToMessageId: "u3" });

    expect(second!.forkedFrom).toEqual({ sessionId: first!.id, messageId: "u3" });
    expect(second!.forkedFrom).not.toEqual({ sessionId: parentId, messageId: "u3" });
    expect(listSessions().find((session) => session.id === parentId)?.forkedFrom).toBeUndefined();
  });

  it("重号工具乱序返回后，分叉和重启保留调用实例与预览引用，预审不落盘", async () => {
    const parent = createSession({ title: "工具" });
    const previewRef = { key: `sha256:${"b".repeat(64)}`, mediaType: "image/png", byteLength: 3 };
    appendMessage(parent.id, user("u1", "查一下"));
    appendMessage(parent.id, {
      id: "a1", role: "assistant", createdAt: 2,
      parts: [
        { type: "toolCall", id: "same", invocationId: "one", toolName: "Read", args: { path: "a.ts" } },
        { type: "toolCall", id: "same", invocationId: "two", toolName: "Read", args: { path: "b.png" } },
        { type: "toolResult", toolCallId: "same", invocationId: "two", content: "image", isError: false,
          previewRef, precheck: { decision: "allow", reason: "live only" } },
        { type: "toolResult", toolCallId: "same", invocationId: "one", content: "source", isError: false },
      ],
    });
    const fork = (await forkSession(parent.id))!;
    const raw = readFileSync(forkFile(fork), "utf8");
    expect(raw).not.toContain("live only");
    expect(raw).toContain('"invocationId":"two"');
    initSessionStore(dir);
    expect(listMessages(fork.id)[1]?.parts).toMatchObject([
      { invocationId: "one" }, { invocationId: "two" },
      { invocationId: "one", content: "source" }, { invocationId: "two", previewRef, content: "image" },
    ]);
  });

  it("显式无效的实例编号不能在恢复或分叉后被当成无编号旧记录", async () => {
    const parent = createSession({ title: "无效编号" });
    await fsp.writeFile(forkFile(parent), JSON.stringify({
      type: "turn", at: new Date().toISOString(), history: [
        { role: "user", parts: [{ type: "text", text: "read" }] },
        { role: "assistant", parts: [{ type: "toolCall", id: "same", invocationId: 7, toolName: "Read", args: {} }] },
        { role: "user", parts: [{ type: "toolResult", toolCallId: "same", invocationId: " ", content: "file" }] },
      ],
    }) + "\n", "utf8");
    initSessionStore(dir);
    const invalid = [{ invocationId: "" }, { invocationId: "" }];
    expect(listMessages(parent.id)[1]?.parts).toMatchObject(invalid);
    const fork = (await forkSession(parent.id))!;
    expect(listMessages(fork.id)[1]?.parts).toMatchObject(invalid);
  });

  it("keeps tool parts through a fork", async () => {
    const parent = createSession({ title: "工具" });
    appendMessage(parent.id, user("u1", "查一下"));
    appendMessage(parent.id, {
      id: "a1",
      role: "assistant",
      parts: [
        { type: "toolCall", id: "tc1", toolName: "Read", args: { path: "a.ts" } },
        { type: "toolResult", toolCallId: "tc1", content: "内容", isError: false },
        { type: "text", text: "结论" },
      ],
      createdAt: 2,
    });
    const fork = await forkSession(parent.id);
    const messages = listMessages(fork!.id);
    expect(messages).toHaveLength(2);
    expect(messages[1]?.parts.map((p) => p.type)).toEqual(["toolCall", "toolResult", "text"]);
  });

  it.each(["fork", "rewind"])("旧实况重号不能在 %s 去掉附属字段后获得猜测的配对", async (mode) => {
    const parent = createSession({ title: "旧实况" });
    appendMessage(parent.id, user("u1", "查一下"));
    appendMessage(parent.id, {
      id: "a1", role: "assistant", createdAt: 2,
      parts: [
        { type: "toolCall", id: "same", toolName: "Read", args: { path: "a" } },
        { type: "toolCall", id: "same", toolName: "Read", args: { path: "b" } },
        { type: "toolResult", toolCallId: "same", content: "second", durationMs: 6, isError: false },
        { type: "toolResult", toolCallId: "same", content: "first", isError: false },
      ],
    });
    const target = mode === "fork" ? (await forkSession(parent.id))! : parent;
    if (mode === "rewind") {
      appendMessage(parent.id, user("edit", "改写"));
      truncateMessagesFrom(parent.id, "edit");
    }
    initSessionStore(dir);
    expect(listMessages(target.id)[1]!.parts.slice(2)).toMatchObject([
      { content: "second", invocationId: "" }, { content: "first", invocationId: "" },
    ]);
  });

  it.each(["fork", "rewind"])("先结束再复用旧编号的调用在 %s 后分别保留其完整结果", async (mode) => {
    const parent = createSession();
    appendMessage(parent.id, user("u1", "read"));
    const call = (id: string) => ({ type: "toolCall" as const, id, toolName: "Read", args: {} });
    const reply = (toolCallId: string, content: string) => ({
      type: "toolResult" as const, toolCallId, content, isError: false, durationMs: 1,
    });
    appendMessage(parent.id, {
      id: "a1", role: "assistant", createdAt: 2,
      parts: [call("a"), call("b"), reply("a", "one"), call("a"), reply("b", "slow"), reply("a", "two")],
    });
    const target = mode === "fork" ? (await forkSession(parent.id))! : parent;
    if (mode === "rewind") {
      appendMessage(parent.id, user("edit", "next"));
      truncateMessagesFrom(parent.id, "edit");
    }
    const history = decodeTranscript(readFileSync(forkFile(target), "utf8")).history;
    expect(history.map((m) => m.parts.map((p) => p.type === "toolCall" ? p.id :
      p.type === "toolResult" ? p.content : p.type))).toEqual([["text"], ["a", "b"], ["one", "slow"], ["a"], ["two"]]);
  });
});

describe("session fork message boundaries", () => {
  it("includes the last user message and leaves the source history unchanged", async () => {
    const parentId = seededParent();
    appendMessage(parentId, user("u3", "末问"));
    appendMessage(parentId, assistant("a3", "末答"));
    const before = listMessages(parentId).map((message) => ({ ...message }));

    const fork = await forkSession(parentId, { upToMessageId: "u3" });

    expect(fork).toBeDefined();
    expect(listMessages(fork!.id).map((message) => messageText(message.parts))).toEqual([
      "第一问",
      "第一答",
      "第二问",
      "第二答",
      "末问",
    ]);
    expect(listMessages(parentId)).toEqual(before);
  });

  it.each([null, 7, {}, "", "   "])("does not copy whole history for malformed cut %j", async (upToMessageId) => {
    const parentId = seededParent();

    const fork = await forkSession(parentId, { upToMessageId } as never);

    expect(fork).toBeUndefined();
    expect(listSessions().map((session) => session.id)).toEqual([parentId]);
    expect(listMessages(parentId).map((message) => messageText(message.parts))).toEqual([
      "第一问",
      "第一答",
      "第二问",
      "第二答",
    ]);
  });

  it("does not copy whole history for an explicit undefined cut", async () => {
    const parentId = seededParent();

    const fork = await forkSession(parentId, { upToMessageId: undefined });

    expect(fork).toBeUndefined();
    expect(listSessions().map((session) => session.id)).toEqual([parentId]);
  });
});

describe("session fork restart and workspace", () => {
  it("keeps the cut, source title, workspace, and direct lineage after restart", async () => {
    const workspaceRoot = path.join(dir, "workspace");
    await fsp.mkdir(workspaceRoot, { recursive: true });
    await fsp.writeFile(path.join(workspaceRoot, "marker.txt"), "keep\n", "utf8");
    const parent = createSession({ title: "原标题", workspaceRoot });
    appendMessage(parent.id, user("u1", "首问"));
    appendMessage(parent.id, assistant("a1", "首答"));
    appendMessage(parent.id, user("u2", "末问"));
    appendMessage(parent.id, assistant("a2", "末答"));
    await persistCompletedTurn(parent.id, [user("u1", "首问"), assistant("a1", "首答")], { inputTokens: 200, outputTokens: 100, totalTokens: 300 });
    await persistCompletedTurn(parent.id, [user("u2", "末问"), assistant("a2", "末答")], { inputTokens: 300, outputTokens: 100, totalTokens: 400 });
    await hydratePersistedTurns(parent.id);
    const persistedUser = listMessages(parent.id)[2]!;
    const fork = await forkSession(parent.id, { upToMessageId: persistedUser.id });
    expect(fork).toBeDefined();

    initSessionStore(dir);
    const restoredFork = listSessions().find((session) => session.id === fork!.id);
    const restoredParent = listSessions().find((session) => session.id === parent.id);

    expect(restoredFork).toMatchObject({
      title: "原标题 · 分叉",
      workspaceRoot,
      forkedFrom: { sessionId: parent.id, messageId: persistedUser.id },
    });
    expect(listMessages(fork!.id).map((message) => messageText(message.parts))).toEqual(["首问", "首答", "末问"]);
    expect(listMessages(parent.id).map((message) => messageText(message.parts))).toEqual(["首问", "首答", "末问", "末答"]);
    expect(restoredParent?.title).toBe("原标题");
    expect(await fsp.readFile(path.join(workspaceRoot, "marker.txt"), "utf8")).toBe("keep\n");
    expect(readdirSync(workspaceRoot)).toEqual(["marker.txt"]);
  });

  it("does not create a worktree or any project directory when isolation is not selected", async () => {
    const projectRoot = path.join(dir, "project");
    const workspaceRoot = path.join(projectRoot, "workspace");
    await fsp.mkdir(workspaceRoot, { recursive: true });
    const parent = createSession({ title: "文本", workspaceRoot });
    appendMessage(parent.id, user("u1", "问"));
    appendMessage(parent.id, assistant("a1", "答"));

    const fork = await forkSession(parent.id, { upToMessageId: "u1", worktree: false });

    expect(fork).toBeDefined();
    expect(fork!.workspaceRoot).toBe(workspaceRoot);
    expect(readdirSync(projectRoot)).toEqual(["workspace"]);
    expect(readdirSync(workspaceRoot)).toEqual([]);
    expect(readdirSync(dir).sort()).toEqual(["project", "sessions", "sessions.json", "sidebar.json"]);
  });
});

describe("session fork billing", () => {
  it("重发保留只有用量的回复，模型上下文不补空消息", () => {
    const session = createSession();
    const completion: ChatMessage["completion"] = {
      providerId: "p", modelId: "m", finishReason: "content-filter", aborted: false,
      usage: { inputTokens: 60, outputTokens: 0 },
    };
    appendMessage(session.id, user("first", "首问"));
    appendMessage(session.id, { ...assistant("empty", ""), parts: [], completion });
    appendMessage(session.id, { ...assistant("retry", ""), parts: [], completion });
    appendMessage(session.id, user("next", "改写"));
    truncateMessagesFrom(session.id, "next");
    const raw = readFileSync(forkFile(session), "utf8");
    expect(decodeTranscript(raw).history.map((m) => m.role)).toEqual(["user"]);
    initSessionStore(dir);
    const restored = listMessages(session.id);
    expect(restored.map((m) => m.completion)).toEqual([undefined, completion, completion]);
    expect(estimateSessionCost(restored, profileWithRates)).toMatchObject({ pricedTurns: 2, amount: 0.00048 });
  });

  it("重发和重启后保留部分用量，仅完整回复进入费用，分叉不重复计价", async () => {
    const { id } = createSession();
    const complete = {
      providerId: "p", modelId: "m", finishReason: "stop" as const, aborted: false,
      usage: { inputTokens: 1000, cachedInputTokens: 500, outputTokens: 200 },
    };
    const partial = {
      ...complete, usageIncomplete: true, usage: { inputTokens: 500, cachedInputTokens: 250, outputTokens: 100 },
    };
    appendMessage(id, user("first", "首问"));
    appendMessage(id, { ...assistant("a1", "完整"), completion: complete });
    appendMessage(id, { ...assistant("a2", "部分"), completion: partial });
    appendMessage(id, user("edit", "再次提问"));
    truncateMessagesFrom(id, "edit");
    initSessionStore(dir);
    const messages = listMessages(id);
    expect(messages.at(-1)?.completion).toEqual(partial);
    expect(summarizeSessionUsage(messages)).toMatchObject({ inputTokens: 1500, cachedInputTokens: 750, outputTokens: 300 });
    const estimate = estimateSessionCost(messages, profileWithRates);
    expect(estimate).toMatchObject({ totalTurns: 2, pricedTurns: 1, amount: 0.0045 });
    expect(estimate.turns.map((turn) => turn.status)).toEqual(["priced", "unavailable"]);
    const fork = (await forkSession(id))!;
    initSessionStore(dir);
    expect(estimateSessionCost(listMessages(fork.id), profileWithRates)).toEqual({ turns: [], pricedTurns: 0, totalTurns: 0 });
  });

  it("连续回复在重发后分别计费，分叉及再次重发仍保留各条回复且不重复计费", async () => {
    const { id } = createSession();
    const completion: ChatMessage["completion"] = {
      providerId: "p", modelId: "m", finishReason: "stop", aborted: false,
      usage: { inputTokens: 500, cachedInputTokens: 250, outputTokens: 100 },
    };
    appendMessage(id, user("u1", "首问"));
    appendMessage(id, { ...assistant("a1", "首答"), completion });
    appendMessage(id, { ...assistant("a2", "续答"), completion: { ...completion, responseId: "second" } });
    appendMessage(id, user("edit", "改写"));
    expect(truncateMessagesFrom(id, "edit")?.keptUserTurns).toBe(1);
    initSessionStore(dir);
    const source = listMessages(id);
    expect(source.map((m) => messageText(m.parts))).toEqual(["首问", "首答", "续答"]);
    expect(source.map((m) => m.completion)).toEqual([undefined, completion, { ...completion, responseId: "second" }]);
    expect(estimateSessionCost(source, profileWithRates)).toMatchObject({ pricedTurns: 2, totalTurns: 2, amount: 0.0045 });

    const fork = (await forkSession(id))!;
    const copied = listMessages(fork.id);
    expect(copied.map((m) => messageText(m.parts))).toEqual(["首问", "首答", "续答"]);
    expect(copied.every((m) => !m.completion)).toBe(true);
    appendMessage(fork.id, user("new", "新的问题"));
    appendMessage(fork.id, { ...assistant("new-answer", "新答"), completion });
    appendMessage(fork.id, user("edit-again", "再次改写"));
    truncateMessagesFrom(fork.id, "edit-again");
    initSessionStore(dir);
    const restored = listMessages(fork.id);
    expect(restored.map((m) => messageText(m.parts))).toEqual(["首问", "首答", "续答", "新的问题", "新答"]);
    expect(estimateSessionCost(restored, profileWithRates)).toMatchObject({ pricedTurns: 1, totalTurns: 1, amount: 0.00225 });
  });

  it("copies completed history without copying its billable completion records before or after restart", async () => {
    const parent = createSession({ title: "计费" });
    appendMessage(parent.id, user("u1", "首问"));
    appendMessage(parent.id, assistant("a1", "首答"));
    appendMessage(parent.id, user("u2", "末问"));
    appendMessage(parent.id, assistant("a2", "末答"));
    await persistCompletedTurn(parent.id, [user("u1", "首问"), assistant("a1", "首答")], { inputTokens: 200, outputTokens: 100, totalTokens: 300 });
    await persistCompletedTurn(parent.id, [user("u2", "末问"), assistant("a2", "末答")], { inputTokens: 300, outputTokens: 100, totalTokens: 400 });
    await hydratePersistedTurns(parent.id);
    expect(summarizeSessionUsage(listMessages(parent.id))?.totalTokens).toBe(700);
    const persistedUser = listMessages(parent.id)[2]!;

    const fork = await forkSession(parent.id, { upToMessageId: persistedUser.id });
    expect(fork).toBeDefined();
    const copied = listMessages(fork!.id);

    expect(copied.map((message) => messageText(message.parts))).toEqual(["首问", "首答", "末问"]);
    const parentMessages = listMessages(parent.id);
    expect(summarizeSessionUsage(parentMessages)?.totalTokens).toBe(700);
    expect(parentMessages.map((message) => message.completion)).toEqual([
      undefined,
      { providerId: "p", modelId: "m", finishReason: "stop", aborted: false, usage: { inputTokens: 200, outputTokens: 100, totalTokens: 300 } },
      undefined,
      { providerId: "p", modelId: "m", finishReason: "stop", aborted: false, usage: { inputTokens: 300, outputTokens: 100, totalTokens: 400 } },
    ]);
    expect(copied.map((message) => message.completion)).toEqual([undefined, undefined, undefined]);
    expect(estimateSessionCost(copied, profileWithRates)).toEqual({ turns: [], pricedTurns: 0, totalTurns: 0 });
    expect(summarizeSessionUsage(copied)).toBeUndefined();
    expect(decodeTranscript(readFileSync(forkFile(fork!), "utf8")).history.map((message) => message.completion))
      .toEqual([undefined, undefined, undefined]);

    initSessionStore(dir);
    const restored = listMessages(fork!.id);
    expect(restored.map((message) => messageText(message.parts))).toEqual(["首问", "首答", "末问"]);
    expect(restored.map((message) => message.completion)).toEqual([undefined, undefined, undefined]);
    expect(estimateSessionCost(restored, profileWithRates)).toEqual({ turns: [], pricedTurns: 0, totalTurns: 0 });
    expect(summarizeSessionUsage(restored)).toBeUndefined();
    expect(summarizeSessionUsage(listMessages(parent.id))?.totalTokens).toBe(700);
  });
});

describe("worktree fork mode (A:95)", () => {
  async function gitRepo(): Promise<string> {
    const { execFile } = await import("node:child_process");
    const { promisify } = await import("node:util");
    const run = promisify(execFile);
    const dir = await fsp.mkdtemp(path.join(tmpdir(), "ic-fork-wt-"));
    await run("git", ["init", "-q", "."], { cwd: dir });
    await fsp.writeFile(path.join(dir, "a.txt"), "committed\n", "utf8");
    await run("git", ["add", "."], { cwd: dir });
    await run(
      "git",
      ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "init"],
      { cwd: dir },
    );
    return dir;
  }

  it("binds the fork session to a detached worktree of the parent HEAD", async () => {
    const repo = await gitRepo();
    const parent = createSession({ title: "父", workspaceRoot: repo });
    appendMessage(parent.id, user("u1", "问"));
    appendMessage(parent.id, assistant("a1", "答"));
    const fork = await await forkSession(parent.id, { upToMessageId: "u1", worktree: true });
    expect(fork).toBeDefined();
    expect(fork!.title).toContain("工作树分叉");
    const root = fork!.workspaceRoot ?? "";
    expect(root.replace(/\\/g, "/")).toContain(".innocence/worktrees/fork_");
    // 工作树真实存在且含父 HEAD 的内容；父检出不受影响。
    const stat = await fsp.stat(path.join(root, "a.txt"));
    expect(stat.isFile()).toBe(true);
    // 会话内历史照常回放。
    expect(listMessages(fork!.id).map((m) => messageText(m.parts))).toEqual(["问"]);
  });

  it("创建工作树后转录写入失败时回收新工作树，原目录不变", async () => {
    const repo = await gitRepo();
    try {
      const parent = createSession({ workspaceRoot: repo });
      const flush = vi.spyOn(fs, "fsyncSync").mockImplementationOnce(() => { throw new Error("disk full"); });
      try {
        await expect(forkSession(parent.id, { worktree: true })).rejects.toThrow("disk full");
      } finally {
        flush.mockRestore();
      }
      expect(readdirSync(path.join(repo, ".innocence", "worktrees"))).toEqual([]);
      expect(readFileSync(path.join(repo, "a.txt"), "utf8")).toBe("committed\n");
      expect(listSessions().map((s) => s.id)).toEqual([parent.id]);
    } finally {
      await fsp.rm(repo, { recursive: true, force: true });
    }
  });

  it("a non-git parent workspace yields undefined (no silent text fallback)", async () => {
    const plain = await fsp.mkdtemp(path.join(tmpdir(), "ic-fork-plain-"));
    const parent = createSession({ title: "非Git", workspaceRoot: plain });
    appendMessage(parent.id, user("u1", "问"));
    const fork = await await forkSession(parent.id, { upToMessageId: "u1", worktree: true });
    expect(fork).toBeUndefined();
  });
});

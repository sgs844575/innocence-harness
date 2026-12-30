import fs from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { decodeTranscript, encodeTurnV2 } from "@innocenceharness/harness-electron";
import { messageText, type ChatMessage } from "../shared/ipc";
import {
  appendMessage, createSession, forkSession, getContextUsage, getSessionTranscriptPath, getSidebarState, initSessionStore,
  listMessages, listSessions, pinSession, renameSession, truncateMessagesFrom, updateContextUsage,
} from "./sessions";
import { SidebarPersistenceError } from "./sidebarIndexStore";

let dir: string;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(tmpdir(), "session-snapshot-"));
  initSessionStore(dir);
});

afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(dir, { recursive: true, force: true });
});

function message(id: string, role: ChatMessage["role"], text: string): ChatMessage {
  return { id, role, parts: [{ type: "text", text }], createdAt: 42 };
}

function blockReplacement() {
  const rename = fs.renameSync;
  return vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
    if (String(to).endsWith(".jsonl")) throw Object.assign(new Error("file busy"), { code: "EBUSY" });
    rename(from, to);
  });
}

describe("会话转录替换", () => {
  it.each([0, 1])("编辑重发保留已产生的会话计量，移除后只剩 %i 轮，分叉不复制", async kept => {
    const { id } = createSession();
    const file = getSessionTranscriptPath(id)!;
    const snapshot = {
      inputTokens: 600, breakdown: { systemPrompt: 0, skills: 0, systemTools: 0, mcpTools: 0, messages: 600, other: 0 },
      cache: { inputTokens: 1200, cachedInputTokens: 820, coverage: { version: 1 as const, reported: 2, requests: 3 } },
      modelId: "current", contextWindow: 4000,
    };
    const row = (turn: string) => encodeTurnV2(turn, "t", [
      { role: "user", parts: [{ type: "text", text: "question" }] },
      { role: "assistant", parts: [{ type: "text", text: "answer" }] },
    ]);
    const usage = JSON.stringify({ type: "context-usage", at: "usage", snapshot }) + "\n";
    fs.appendFileSync(file, row("first") + row("second") + usage, "utf8");
    initSessionStore(dir);
    expect(getContextUsage(id)).toEqual(snapshot);
    const fork = (await forkSession(id))!;
    expect(getContextUsage(fork.id)).toBeNull();
    expect(truncateMessagesFrom(id, listMessages(id)[kept * 2]!.id)?.keptUserTurns).toBe(kept);
    expect(fs.readFileSync(file, "utf8").match(/"context-usage"/g)).toHaveLength(1);
    initSessionStore(dir);
    expect(getContextUsage(id)).toEqual(snapshot);
    expect(getContextUsage(fork.id)).toBeNull();
    expect(listMessages(id)).toHaveLength(kept * 2);
  });

  it("无真实容量时只给运行时播种，不在查询面伪造零容量，重发后仍保留请求覆盖", () => {
    const { id } = createSession();
    const snapshot = {
      cacheOnly: true as const, inputTokens: 0,
      breakdown: { systemPrompt: 0, skills: 0, systemTools: 0, mcpTools: 0, messages: 0, other: 0 },
      cache: { inputTokens: 0, cachedInputTokens: 0, coverage: { version: 1 as const, reported: 0, requests: 1 } },
    };
    appendMessage(id, message("start", "user", "question"));
    updateContextUsage(id, snapshot);
    expect(getContextUsage(id)).toBeNull();
    expect(getContextUsage(id, { includeCacheOnly: true })).toEqual(snapshot);
    expect(truncateMessagesFrom(id, "start")?.keptUserTurns).toBe(0);
    initSessionStore(dir);
    expect(getContextUsage(id)).toBeNull();
    expect(getContextUsage(id, { includeCacheOnly: true })).toEqual(snapshot);
  });

  it("重发后只保留前缀轮次身份，分叉另存只读身份", async () => {
    const { id } = createSession();
    const file = getSessionTranscriptPath(id)!;
    const row = (turnId: string) => encodeTurnV2(turnId, "t", [
      { role: "user", parts: [{ type: "text", text: "问" }] },
      { role: "assistant", parts: [{ type: "text", text: "答" }] },
    ]);
    fs.appendFileSync(file, row("persisted-first") + row("discarded"), "utf8");
    initSessionStore(dir);
    const fork = (await forkSession(id))!;
    const ids = (sessionId: string) => decodeTranscript(fs.readFileSync(getSessionTranscriptPath(sessionId)!, "utf8"))
      .routes.get("main")!.turnIds;
    const inherited = ids(fork.id);
    expect(inherited).toHaveLength(2);
    expect(inherited.every((turnId) => turnId.startsWith("fork_"))).toBe(true);
    truncateMessagesFrom(fork.id, listMessages(fork.id)[2]!.id);
    truncateMessagesFrom(id, listMessages(id)[2]!.id);
    expect(ids(id)).toEqual(["persisted-first"]);
    expect(ids(fork.id)).toEqual([inherited[0]]);
    initSessionStore(dir);
    expect(listMessages(id).map((item) => item.id)).toEqual(["msg_restored_0", "msg_restored_1"]);
  });

  it("侧栏文件无法替换时仍能重发和分叉，显式置顶仍须写入成功", async () => {
    const { id } = createSession();
    appendMessage(id, message("first", "user", "保留"));
    appendMessage(id, message("cut", "user", "改写"));
    const sidebar = path.join(dir, "sidebar.json");
    fs.renameSync(sidebar, sidebar + ".previous");
    fs.mkdirSync(sidebar); // 只让侧栏的重命名失败，主转录和会话索引仍可写。

    expect(truncateMessagesFrom(id, "cut")?.keptUserTurns).toBe(1);
    appendMessage(id, message("new", "user", "新问题"));
    const fork = (await forkSession(id))!;
    expect(getSidebarState().order).toEqual([fork.id, id]);
    expect(() => pinSession(fork.id, true)).toThrow(SidebarPersistenceError);
    expect(getSidebarState().pinned[fork.id]).toBe(false);

    fs.rmdirSync(sidebar);
    pinSession(fork.id, true);
    initSessionStore(dir);
    expect(getSidebarState().pinned[fork.id]).toBe(true);
    expect(listMessages(fork.id).map((m) => messageText(m.parts))).toEqual(["保留", "新问题"]);
  });

  it("文件占用时拒绝重发，保留内存、转录和索引，解锁后原切口可重试", () => {
    const { id } = createSession({ title: "原题" });
    const file = getSessionTranscriptPath(id)!;
    fs.appendFileSync(file, encodeTurnV2("original", "t1", [
      { role: "user", parts: [{ type: "text", text: "原问题" }] },
      { role: "assistant", parts: [{ type: "text", text: "原回答" }] },
    ]), "utf8");
    initSessionStore(dir);
    const messages = structuredClone(listMessages(id));
    const index = path.join(dir, "sessions.json");
    const sidebar = path.join(dir, "sidebar.json");
    const files = [file, index, sidebar];
    const bytes = files.map((name) => fs.readFileSync(name));
    const sessions = listSessions();
    const lock = blockReplacement();
    expect(() => truncateMessagesFrom(id, messages[0]!.id)).toThrow();
    lock.mockRestore();

    expect(listMessages(id)).toEqual(messages);
    expect(listSessions()).toEqual(sessions);
    expect(files.map((name) => fs.readFileSync(name))).toEqual(bytes);
    expect(fs.readdirSync(path.dirname(file))).toEqual([path.basename(file)]);
    expect(truncateMessagesFrom(id, messages[0]!.id)?.keptUserTurns).toBe(0);
    expect(decodeTranscript(fs.readFileSync(file, "utf8")).meta?.id).toBe(id);
    initSessionStore(dir);
    expect(listMessages(id)).toEqual([]);
  });

  it("写入失败时不发布分叉或遗留可在重启后被扫描到的半份会话", async () => {
    const { id } = createSession();
    appendMessage(id, message("first", "user", "原问题"));
    const directory = path.dirname(getSessionTranscriptPath(id)!);
    const lock = blockReplacement();
    await expect(forkSession(id)).rejects.toThrow();
    lock.mockRestore();
    expect(listSessions().map((s) => s.id)).toEqual([id]);
    expect(fs.readdirSync(directory)).toEqual([`${id}.jsonl`]);
    initSessionStore(dir);
    expect(listSessions().map((s) => s.id)).toEqual([id]);
  });

  it("长分叉与重发都先写自描述头，丢失索引后恢复最新标题、项目与直接来源", async () => {
    const workspaceRoot = "D:/project";
    const { id } = createSession({ title: "起点", workspaceRoot });
    const text = "很长的回答".repeat(2048);
    appendMessage(id, message("first", "user", "首问"));
    appendMessage(id, message("answer", "assistant", text));
    appendMessage(id, message("cut", "user", "可重发"));
    const fork = (await forkSession(id, { upToMessageId: "cut" }))!;
    const file = getSessionTranscriptPath(fork.id)!;
    const header = () => JSON.parse(fs.readFileSync(file, "utf8").split("\n")[0]!);
    const lineage = { sessionId: id, messageId: "cut" };
    expect(header()).toMatchObject({ type: "session-meta", workspaceRoot, forkedFrom: lineage });
    const cut = listMessages(fork.id).at(-1)!;
    truncateMessagesFrom(fork.id, cut.id);
    expect(header()).toMatchObject({ type: "session-meta", workspaceRoot, forkedFrom: lineage });
    renameSession(fork.id, "重命名");
    fs.unlinkSync(path.join(dir, "sessions.json"));
    initSessionStore(dir);
    expect(listSessions().find((s) => s.id === fork.id)).toMatchObject({
      title: "重命名", createdAt: fork.createdAt, workspaceRoot, forkedFrom: lineage,
    });
    expect(listMessages(fork.id).map((m) => messageText(m.parts))).toEqual(["首问", text]);
  });
});

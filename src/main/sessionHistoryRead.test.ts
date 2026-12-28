import fs from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { encodeTurnV2 } from "@innocenceharness/harness-electron";
import { messageText, type ChatMessage } from "../shared/ipc";
import { hydrateSessionMessages } from "./sessionHydration";
import type { SessionRecord } from "./sessionIndexStore";
import {
  appendMessage, createSession, forkSession, getContextUsage, getSessionTranscriptPath,
  initSessionStore, listMessages, listSessions, truncateMessagesFrom,
} from "./sessions";

let root: string;
const unavailable = /^Session history unavailable$/;
const pair = encodeTurnV2("old", "2026-12-18T00:00:00.000Z", [
  { role: "user", parts: [{ type: "text", text: "原问题" }] },
  { role: "assistant", parts: [{ type: "text", text: "原回答" }] },
]);
const next: ChatMessage = { id: "fresh", role: "user", parts: [{ type: "text", text: "新问题" }], createdAt: 42 };

beforeEach(() => {
  root = fs.mkdtempSync(path.join(tmpdir(), "session-history-"));
  initSessionStore(root);
});

afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(root, { recursive: true, force: true });
});

function restored() {
  const { id } = createSession({ title: "测试" });
  const file = getSessionTranscriptPath(id)!;
  fs.appendFileSync(file, pair, "utf8");
  initSessionStore(root);
  return { id, file };
}

describe("会话记录读取保护", () => {
  it.each(["EBUSY", "EACCES"])("%s 时拒绝按空缓存写入或分叉，恢复后重发仍保留原问答", async (code) => {
    const { id, file } = restored();
    const index = path.join(root, "sessions.json");
    const bytes = [file, index].map((p) => fs.readFileSync(p));
    const before = listSessions();
    const read = fs.readFileSync;
    const lock = vi.spyOn(fs, "readFileSync").mockImplementation((...args: Parameters<typeof fs.readFileSync>) => {
      if (args[0] === file) throw Object.assign(new Error("private-fixture"), { code });
      return read(...args);
    });
    expect(() => listMessages(id)).toThrow(unavailable);
    expect(() => getContextUsage(id)).toThrow(unavailable);
    expect(() => appendMessage(id, next)).toThrow(unavailable);
    await expect(forkSession(id)).rejects.toThrow(unavailable);
    expect(() => truncateMessagesFrom(id, "msg_restored_0")).toThrow(unavailable);
    lock.mockRestore();
    expect(listSessions()).toEqual(before);
    expect([file, index].map((p) => fs.readFileSync(p))).toEqual(bytes);
    appendMessage(id, next);
    expect(truncateMessagesFrom(id, next.id)?.keptUserTurns).toBe(1);
    initSessionStore(root);
    expect(listMessages(id).map((m) => messageText(m.parts))).toEqual(["原问题", "原回答"]);
  });

  it("已登记的文件暂时消失时不写入自描述行，文件恢复后可再次读取", () => {
    const { id, file } = restored();
    const backup = file + ".saved";
    fs.renameSync(file, backup);
    expect(() => listMessages(id)).toThrow(unavailable);
    expect(fs.existsSync(file)).toBe(false);
    fs.renameSync(backup, file);
    expect(listMessages(id)).toHaveLength(2);
  });

  it("索引有历史但文件为空时保留原记录，真正的新会话仍可读取", () => {
    const file = path.join(root, "empty.jsonl");
    fs.writeFileSync(file, "", "utf8");
    const entry: SessionRecord = {
      id: "older", title: "测试", workspaceRoot: "", createdAt: 1, updatedAt: 2,
      messagesLoaded: false, messageCount: 2, messages: [],
    };
    const before = structuredClone(entry);
    const persistIndex = vi.fn();
    for (const transcriptFile of [null, file]) {
      expect(() => hydrateSessionMessages(entry, { transcriptFile, persistIndex })).toThrow(unavailable);
      expect(entry).toEqual(before);
    }
    expect(persistIndex).not.toHaveBeenCalled();
    entry.messageCount = 0;
    hydrateSessionMessages(entry, { transcriptFile: null, persistIndex });
    expect(entry.messagesLoaded).toBe(true);
    expect(listMessages(createSession().id)).toEqual([]);
  });

  it.each(["", "header", "torn"])("索引重建后拒绝把短读 %s 发布为空历史，恢复后重新读取", (kind) => {
    const { id, file } = restored();
    fs.unlinkSync(path.join(root, "sessions.json"));
    initSessionStore(root);
    const bytes = fs.readFileSync(file, "utf8");
    const header = bytes.split("\n")[0] + "\n";
    const fragment = kind === "" ? "" : header + (kind === "torn" ? '{"type":"turn-v2"' : "");
    fs.writeFileSync(file, fragment, "utf8");
    expect(() => listMessages(id)).toThrow(unavailable);
    expect(() => appendMessage(id, next)).toThrow(unavailable);
    fs.writeFileSync(file, bytes, "utf8");
    expect(listMessages(id)).toHaveLength(2);
  });

  it("发生短读且连第一行都未读全时，不把完好的原文件误移作损坏文件", () => {
    const { id, file } = restored();
    const original = fs.readFileSync(file, "utf8");
    const read = fs.readFileSync;
    const partial = vi.spyOn(fs, "readFileSync").mockImplementation((...args: Parameters<typeof fs.readFileSync>) =>
      args[0] === file ? original.slice(0, 10) : read(...args));
    expect(() => listMessages(id)).toThrow(unavailable);
    partial.mockRestore();
    expect(fs.readFileSync(file, "utf8")).toEqual(original);
    expect(listMessages(id)).toHaveLength(2);
  });

  it("仅有合法头和损坏正文时保护索引记载的旧会话", () => {
    const { id, file } = restored();
    expect(listMessages(id)).toHaveLength(2);
    const header = fs.readFileSync(file, "utf8").split("\n")[0]!;
    fs.writeFileSync(file, header + '\n{"type":"turn-v2","messages":[', "utf8");
    initSessionStore(root);
    expect(() => listMessages(id)).toThrow(unavailable);
    expect(listSessions()[0]?.messageCount).toBe(2);
  });

  it("损坏记录移开失败时保留原件并拒绝续写，成功移开后才提示恢复", () => {
    const { id, file } = restored();
    const damaged = Buffer.alloc(128);
    fs.writeFileSync(file, damaged);
    const lock = vi.spyOn(fs, "renameSync").mockImplementation(() => { throw new Error("private-fixture"); });
    expect(() => listMessages(id)).toThrow(unavailable);
    expect(() => appendMessage(id, next)).toThrow(unavailable);
    expect(fs.readFileSync(file)).toEqual(damaged);
    lock.mockRestore();
    expect(messageText(listMessages(id)[0]!.parts)).toContain("会话记录损坏");
    const saved = fs.readdirSync(path.dirname(file)).find((name) => name.includes(".corrupt-"));
    expect(fs.readFileSync(path.join(path.dirname(file), saved!))).toEqual(damaged);
  });
});

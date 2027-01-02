import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { encodeTurnV2, encodeTurnV3 } from "@innocenceharness/harness-electron";
import type { ChatMessage, MessagePart } from "../../shared/ipc";
import type { SearchFilter, SessionSearchApi } from "../../shared/sessionSearchIpc";
import { initAppDataRoot } from "../appDataRoot";
import { attachmentStore, importAttachmentFromBytes } from "../attachments";
import {
  appendMessage, archiveSession, createSession, deleteAfterDispose, forkSession, getSession,
  getSessionTranscriptPath, initSessionStore, listMessages, renameSession, truncateMessagesFrom, updateMessage,
} from "../sessions";
import { createSessionSearch } from "./index";

let root: string;
let search: SessionSearchApi;
const text = (text: string) => ({ type: "text" as const, text });
const send = (session: string, id: string, parts: MessagePart[], role: ChatMessage["role"] = "user") =>
  appendMessage(session, { id, createdAt: Date.now(), parts, role });
const find = (query: string, filter: SearchFilter = "all", cursor?: string) => search.searchSessions({ query, filter, cursor });
const at = "2026-12-20T16:00:00.000Z";

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), "history-search-"));
  initAppDataRoot(root);
  initSessionStore(root);
  search = createSessionSearch();
});
afterEach(async () => {
  await search.cancelSessionSearch();
  vi.restoreAllMocks();
  await fs.rm(root, { recursive: true, force: true });
});

describe("可见历史与命中坐标", () => {
  it("冷读末次轮次快照，正文、相同工具和合并后的片段与实际水合一致", async () => {
    const { id } = createSession({ title: "重试", workspaceRoot: path.join(root, "project") });
    const file = getSessionTranscriptPath(id)!;
    const old = encodeTurnV2("turn", at, [{ role: "user", parts: [text("discarded")] }]);
    const row = encodeTurnV2("turn", at, [
      { role: "user", parts: [text("<system-reminder>hidden"), text("重试"), text("hidden injection")] },
      { role: "assistant", parts: [
        { type: "thinking", text: "hidden reasoning" }, text("ReTrY"),
        { type: "toolCall", id: "a", toolName: "Read", args: { text: "hidden args" } },
        { type: "toolCall", id: "b", toolName: "Read", args: {} },
      ] },
      { role: "user", parts: [
        { type: "toolResult", toolCallId: "a", content: "first NET::[E-408]+", isError: true },
        { type: "toolResult", toolCallId: "b", content: "next NET::[E-408]+", isError: true },
      ] },
      { role: "assistant", parts: [text("重试")] },
    ]);
    const child = encodeTurnV3({ at, turnId: "aux", routeId: "child", eventId: "other", checkpointId: "x",
      parentTurnId: "turn", messages: [{ role: "user", parts: [text("hidden route")] }] });
    await fs.appendFile(file, old + row + row + child, "utf8");
    initSessionStore(root);
    const cache = path.join(root, "sessions.json");
    const originals = await Promise.all([fs.readFile(file), fs.readFile(cache)]);
    expect((await find(" hidden ")).hits).toEqual([]);
    expect((await find("discarded")).hits).toEqual([]);
    expect((await find("retry")).hits).toMatchObject([{ match: "ReTrY", role: "assistant", partIndex: 1 }]);
    expect((await find("重试")).hits).toMatchObject([
      { source: "title", project: "project" }, { source: "message", role: "user", messageIndex: 0, partIndex: 0 },
      { source: "message", role: "assistant", messageIndex: 1, partIndex: 6 },
    ]);
    const query = "NET::[E-408]+";
    const output = await find(query, "tool");
    expect(output.hits).toMatchObject([
      { source: "tool", label: "Read", messageIndex: 1, partIndex: 4, run: 1, before: "first " },
      { source: "tool", label: "Read", messageIndex: 1, partIndex: 5, run: 2, before: "next " },
    ]);
    expect(getSession(id)?.messagesLoaded).toBe(false);
    expect(await Promise.all([fs.readFile(file), fs.readFile(cache)])).toEqual(originals);
    const hit = output.hits[1]!;
    expect(listMessages(id)[hit.messageIndex!]!.parts[hit.partIndex!]).toMatchObject({ toolCallId: "b" });
    expect(await search.verifySearchHit(query, hit)).toEqual(hit);
    expect(await search.verifySearchHit(query, { ...hit, partIndex: 4 })).toBeNull();
  });

  it("仅搜索已发送主会话，排除无配对的工具结果和未确认的用户占位", async () => {
    search = createSessionSearch({ provisional: (_session, id) => id === "waiting" });
    const { id } = createSession({ title: "ok" });
    const hidden = createSession({ aux: true, title: "excluded" });
    send(hidden.id, "q", [text("excluded")]);
    send(id, "waiting", [text("excluded")]);
    send(id, "visible", [text("first"), text("second phrase"), text("<system-reminder>excluded")]);
    send(id, "reply", [{ type: "toolResult", toolCallId: "lost", content: "excluded", isError: false }], "assistant");
    expect((await find("excluded")).hits).toEqual([]);
    expect((await find("phrase")).hits).toMatchObject([{ messageIndex: 1, partIndex: 0, offset: 12, before: "firstsecond " }]);
  });

  it("按可见正文段拼接跨片段的词和凭据，工具调用仍是分段边界", async () => {
    const { id } = createSession({ title: "示例" });
    send(id, "reply", [
      text("NET::"), { type: "thinking", text: "invisible" }, text("E-408\nAuthorization: Bearer "),
      text("SAFE_FAKE_VALUE next"), { type: "toolCall", id: "one", toolName: "Read", args: {} }, text("visible"),
    ], "assistant");
    const [hit] = (await find("NET::E-408")).hits;
    expect(hit).toMatchObject({ partIndex: 0, offset: 0 });
    expect(await search.verifySearchHit("NET::E-408", hit!)).toEqual(hit);
    for (const term of ["invisible", "SAFE_FAKE_VALUE", "nextvisible"]) expect((await find(term)).hits).toEqual([]);
    expect(JSON.stringify(await find("next"))).not.toContain("SAFE_FAKE_VALUE");
  });

  it("全量不可读与混合损坏、确无命中分开处理", async () => {
    const { id } = createSession({ title: "示例" });
    const file = getSessionTranscriptPath(id)!;
    await fs.appendFile(file, "{bad\n", "utf8");
    initSessionStore(root);
    expect(await find("needle", "message")).toMatchObject({ failed: true, hits: [] });
    await fs.appendFile(file, encodeTurnV2("q", at, [{ role: "user", parts: [text("needle")] }]), "utf8");
    initSessionStore(root);
    expect(await find("needle", "message")).toMatchObject({ partial: true, hits: [{ sessionId: id }] });
  });

  it("同名并且只有附件的消息按真实对象定位，支持预览范围之外的命中及可信页码", async () => {
    const { id } = createSession({ title: "记录" });
    const importText = async (value: string) => (await importAttachmentFromBytes("same.txt", Buffer.from(value))).part;
    const a = await importText("alpha marker");
    const b = await importText("b".repeat(2_000) + " marker");
    b.representations[0]!.page = 7;
    send(id, "files", [a, b, { ...b, representations: [] }]);
    const result = await find("marker", "attachment");
    expect(result.partial).toBe(false);
    expect(result.hits).toMatchObject([
      { source: "attachment", label: "same.txt", attachmentNo: 1, partIndex: 0, offset: 6 },
      { source: "attachment", label: "same.txt", attachmentNo: 2, partIndex: 1, offset: 2001, representationIndex: 0, page: 7 },
    ]);
    const [first, second] = result.hits;
    expect(first?.page).toBeUndefined();
    expect(await search.verifySearchHit("marker", second!)).toEqual(second);
    await attachmentStore().delete(b.representations[0]!.content.key);
    expect(await search.verifySearchHit("marker", second!)).toBeNull();
    expect(await find("marker")).toEqual({ hits: [first], partial: true });
    await importText("b".repeat(2_000) + " marker");
    expect((await find("marker")).partial).toBe(false);
  });

  it("摘要脱敏在裁剪之前完成，命中位置不因隐藏敏感值而漂移", async () => {
    const { id } = createSession({ title: "token=example-private" });
    const content = "Password: " + "PRIVATE".repeat(56) + " found Authorization: Bearer NEVER-SHOW";
    send(id, "q", [text(content)]);
    const page = await find("found");
    expect(JSON.stringify(page)).not.toMatch(/PRIVATE|NEVER-SHOW|example-private/i);
    expect(page.hits[0]).toMatchObject({ offset: content.indexOf("found"), match: "found" });
    expect((await find("PRIVATE")).hits).toEqual([]);
    expect((await find("NEVER-SHOW")).hits).toEqual([]);
  });

  it("损坏的会话只标记覆盖不全，不移动原件或发布自愈提示", async () => {
    const { id } = createSession({ title: "正常" });
    const bad = createSession({ title: "坏记录" });
    await fs.appendFile(getSessionTranscriptPath(id)!, encodeTurnV2("q", at, [{ role: "user", parts: [text("正文")] }]), "utf8");
    const file = getSessionTranscriptPath(bad.id)!;
    await fs.writeFile(file, Buffer.alloc(128));
    initSessionStore(root);
    expect(await find("正文")).toMatchObject({ partial: true, hits: [{ sessionId: id }] });
    expect(getSession(bad.id)?.messagesLoaded).toBe(false);
    expect(await fs.readFile(file)).toEqual(Buffer.alloc(128));
    expect(await find("   ")).toEqual({ hits: [], partial: false });
  });
});

describe("分页、重新核实与取消", () => {
  it("首次打开冷会话校正消息数不打断下一页，后续追加使旧游标失效", async () => {
    const { id } = createSession({ title: "多页" });
    await fs.appendFile(getSessionTranscriptPath(id)!, encodeTurnV2("round", at, [
      { role: "user", parts: [text("重试".repeat(30))] },
    ]), "utf8");
    initSessionStore(root);
    expect(getSession(id)?.messageCount).toBe(0);
    const first = await find("重试");
    expect(first.cursor).toBeDefined();
    expect(listMessages(id)).toHaveLength(1);
    const second = await find("重试", "all", first.cursor);
    expect(second.hits[0]?.matchNo).toBe(13);
    send(id, "reply", [text("新增内容")], "assistant");
    expect((await find("重试", "all", second.cursor)).stale).toBe(true);
  });

  it("同一长消息连续读取 28 个位置，定位不消耗列表游标", async () => {
    const { id } = createSession();
    const query = "abc";
    send(id, "q", [text("x".repeat(128 * 1024 - 1) + "abc ".repeat(28))]);
    const first = await find(query, "message");
    expect(first.hits).toHaveLength(12);
    expect(first.hits[0]?.offset).toBe(128 * 1024 - 1);
    expect(first.hits.every((h) => h.before.length < 60 && h.after.length < 75)).toBe(true);
    expect(await search.verifySearchHit(query, first.hits[7]!)).toEqual(first.hits[7]);
    const second = await find(query, "message", first.cursor);
    expect(second.hits).toHaveLength(12);
    expect(second.hits[0]?.matchNo).toBe(13);
    expect((await find(query, "message", first.cursor)).stale).toBe(true);
    const third = await find(query, "message", second.cursor);
    expect(third.hits).toHaveLength(4);
    expect(third.cursor).toBeUndefined();
    const all = [...first.hits, ...second.hits, ...third.hits];
    expect(new Set(all.map((hit) => hit.key)).size).toBe(28);
    expect(all.map((h) => h.offset)).toEqual(Array.from({ length: 28 }, (_, i) => 128 * 1024 - 1 + 4 * i));
  });

  it("标题、归档、删除与原文更改使旧结果失效，同名会话不能替代", async () => {
    const { id } = createSession({ title: "Same" });
    createSession({ title: "Same" });
    const row = (await find("same", "title")).hits.find((x) => x.sessionId === id)!;
    renameSession(id, "Changed");
    expect(await search.verifySearchHit("same", row)).toBeNull();
    send(id, "q", [text("find ".repeat(18))]);
    const initial = await find("find");
    const hit = initial.hits[0]!;
    updateMessage(id, "q", { parts: [text("find ".repeat(18) + "changed")] });
    expect(await search.verifySearchHit("find", hit)).toBeNull();
    expect((await find("find", "all", initial.cursor)).stale).toBe(true);
    const changed = await find("find");
    archiveSession(id, true);
    expect(await search.verifySearchHit("find", changed.hits[0]!)).toBeNull();
    expect((await find("find", "all", changed.cursor)).stale).toBe(true);
    expect((await find("find")).hits).toHaveLength(0);
    archiveSession(id, false);
    const restored = (await find("find")).hits[0]!;
    expect(restored.sessionId).toBe(id);
    await deleteAfterDispose(id, async () => {});
    expect(await search.verifySearchHit("find", restored)).toBeNull();
  });

  it("分叉、截断重发与重启后只保留各自历史中可见的原文", async () => {
    const { id } = createSession({ title: "主会话" });
    send(id, "q", [text("old text")]);
    send(id, "a", [text("old reply")], "assistant");
    const fork = await forkSession(id);
    const initial = await find("old", "message");
    expect(initial.hits).toHaveLength(4);
    const original = initial.hits.find((hit) => hit.sessionId === id)!;
    truncateMessagesFrom(id, "q");
    send(id, "q2", [text("new text")]);
    expect(await search.verifySearchHit("old", original)).toBeNull();
    expect((await find("new", "message")).hits).toHaveLength(1);
    initSessionStore(root);
    expect((await find("old", "message")).hits.map((h) => h.sessionId)).toEqual([fork!.id, fork!.id]);
  });

  it("换词、关闭和不同窗口的游标不互相污染，非法请求不回显内容", async () => {
    const { id } = createSession({ title: "keep" });
    send(id, "q", [text("needle ".repeat(50))]);
    const first = find("needle");
    const second = find("keep");
    expect((await first).stale).toBe(true);
    expect((await second).hits).toHaveLength(1);
    const page = await find("needle");
    const fresh = createSessionSearch();
    expect((await fresh.searchSessions({ query: "needle", filter: "all", cursor: page.cursor })).stale).toBe(true);
    await search.cancelSessionSearch();
    expect((await find("needle", "all", page.cursor)).stale).toBe(true);
    await expect(find("confidential".repeat(50))).rejects.toThrow(/^Invalid search request\.$/);
    await expect(find("abc", "invalid" as SearchFilter)).rejects.toThrow(/^Invalid search request\.$/);
    expect(await search.verifySearchHit("needle", { ...page.hits[0]!, offset: -1 })).toBeNull();
  });
});

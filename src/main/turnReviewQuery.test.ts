import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { encodeTurnV2 } from "@innocenceharness/harness-electron";
import { sha256Bytes, type TurnReviewInputFile } from "@innocenceharness/task-workspace";
import { turnReviewDirectory } from "./turnReviewArchive";
import { queryTurnReview, saveTurnReview, turnReviewSummary } from "./turnReviewQuery";
import * as sessions from "./sessions";

let dataRoot: string;
let workspaceRoot: string;
let sessionId: string;
beforeEach(async () => {
  dataRoot = await fs.mkdtemp(path.join(os.tmpdir(), "turn-history-"));
  workspaceRoot = await fs.realpath(await fs.mkdtemp(path.join(dataRoot, "project-")));
  sessions.initSessionStore(dataRoot);
  sessionId = sessions.createSession({ workspaceRoot }).id;
});
afterEach(async () => {
  vi.restoreAllMocks();
  for (const session of sessions.listSessions()) await sessions.turnReviews()!.settled(session.id);
  await fs.rm(dataRoot, { recursive: true, force: true, maxRetries: 3 });
});

function file(before: string | null, after: string | null, name = "docs/abc.ts"): TurnReviewInputFile {
  return {
    path: name, sources: ["edit"], before: before === null ? null : Buffer.from(before),
    after: after === null ? null : Buffer.from(after),
  };
}

async function turn(turnId: string, files: TurnReviewInputFile[]) {
  const parts = [{ type: "text" as const, text: "same" }];
  const time = new Date();
  sessions.appendMessage(sessionId, { id: "prompt-" + turnId, role: "user", parts, createdAt: +time });
  sessions.appendMessage(sessionId, { id: turnId, role: "assistant", parts, createdAt: +time, streaming: true });
  await saveTurnReview({ sessionId, routeId: "main", turnId, workspaceRoot, files, issues: [] });
  await fs.appendFile(sessions.getSessionTranscriptPath(sessionId)!, encodeTurnV2(turnId, time.toISOString(), [
    { role: "user", parts }, { role: "assistant", parts },
  ]), "utf8");
  sessions.updateMessage(sessionId, turnId, { streaming: false });
  return queryTurnReview({ sessionId, messageId: turnId });
}

describe("从会话实际可见的助手消息读取本轮历史", () => {
  it("运行历史只返回经过过滤的文件数，区分真实空轮次、受限和已移除的证据", async () => {
    const query = { sessionId, messageId: "automatic" };
    await turn("automatic", [file("left", "right"), file("old", "new", "other.txt")]);
    const summary = await turnReviewSummary(query, async (record) => ({
      ...record, files: record.files.slice(0, 1), issues: ["ignored"],
    }));
    expect(summary).toEqual({ fileCount: 1, partial: true });
    await turn("empty", []);
    expect(await turnReviewSummary({ sessionId, messageId: "empty" }, async (record) => record))
      .toEqual({ fileCount: 0, partial: false });
    expect(await turnReviewSummary(query, async (record) => {
      sessions.initSessionStore(dataRoot);
      return record;
    })).toBeUndefined();
  });

  it("相同回复和路径区分轮次，手改、重开、重发和分叉不改变历史差异", async () => {
    const first = await turn("m1", [file("前\r\n", "中\r\n")]);
    expect(first).toMatchObject({
      state: "recorded", issues: [], files: [{ path: "docs/abc.ts", change: "modified", kind: "text",
        hunks: [{ before: "前\r\n", after: "中\r\n", oldStart: 1, newStart: 1 }] }],
    });
    expect(JSON.stringify(first)).not.toContain("workspaceRoot");
    expect(JSON.stringify(first)).not.toContain("beforeHash");
    const second = await turn("m2", [file("中\r\n", "后\n")]);
    expect(second).not.toEqual(first);
    await fs.mkdir(path.join(workspaceRoot, "docs"));
    const manual = path.join(workspaceRoot, "docs/abc.ts");
    await fs.writeFile(manual, "later edit");
    sessions.initSessionStore(dataRoot);
    const messages = sessions.listMessages(sessionId);
    const prompt = messages[2]!.id;
    const query = { sessionId, messageId: messages[1]!.id };
    expect(await queryTurnReview(query)).toEqual(first);
    expect(await queryTurnReview({ sessionId, messageId: messages[3]!.id })).toEqual(second);
    const child = (await sessions.forkSession(sessionId, { upToMessageId: prompt }))!;
    const inherited = { sessionId: child.id, messageId: sessions.listMessages(child.id)[1]!.id };
    expect(await queryTurnReview(inherited)).toEqual({ ...first, inherited: true });
    sessions.truncateMessagesFrom(sessionId, prompt);
    await sessions.turnReviews()!.settled(sessionId);
    expect(await sessions.turnReviews()!.read(sessionId, "m2", async () => true)).toBeNull();
    sessions.initSessionStore(dataRoot);
    expect(await queryTurnReview(query)).toEqual(first);
    expect(await fs.readFile(manual, "utf8")).toBe("later edit");
    await sessions.deleteAfterDispose(sessionId, async () => {});
    await expect(fs.stat(turnReviewDirectory(dataRoot, sessionId))).rejects.toMatchObject({ code: "ENOENT" });
    await expect(queryTurnReview(query)).rejects.toThrow();
    expect(await queryTurnReview(inherited)).toEqual({ ...first, inherited: true });
  }, 30_000);

  it("旧记录、无修改、空文件增删、二进制及超限各自明确，拒绝未完结、用户和未知消息", async () => {
    const legacy = { sessionId, messageId: "legacy" };
    sessions.appendMessage(sessionId, { id: legacy.messageId, role: "assistant", createdAt: 0, parts: [] });
    expect(await queryTurnReview(legacy)).toEqual({ state: "missing", issues: [], files: [] });
    expect(await turn("clean", [])).toEqual({ state: "recorded", issues: [], files: [] });
    const view = await turn("changes", [
      file(null, "", "empty"), file("", null, "removed"), file(null, "\0private", "media"), file(null, "x".repeat(270000), "big"),
    ]);
    expect(view.files).toEqual(expect.arrayContaining([
      expect.objectContaining({ path: "empty", kind: "empty", change: "created" }),
      expect.objectContaining({ path: "removed", kind: "empty", change: "deleted" }),
      expect.objectContaining({ path: "media", kind: "binary", hunks: [] }),
      expect.objectContaining({ path: "big", kind: "large", hunks: [] }),
    ]));
    expect(JSON.stringify(view).length).toBeLessThan(1000);
    sessions.appendMessage(sessionId, { id: "running", role: "assistant", createdAt: 1, parts: [], streaming: true });
    for (const messageId of ["unknown", "prompt-clean", "running", ""]) {
      await expect(queryTurnReview({ sessionId, messageId })).rejects.toThrow();
    }
    const other = sessions.createSession({ workspaceRoot }).id;
    await expect(queryTurnReview({ sessionId: other, messageId: "changes" })).rejects.toThrow();
    await saveTurnReview({ sessionId: other, routeId: "main", turnId: "changes", workspaceRoot, files: [], issues: [] });
    await expect(fs.stat(turnReviewDirectory(dataRoot, other))).rejects.toMatchObject({ code: "ENOENT" });
  }, 30_000);

  it("存储对象损坏时报错且不泄露本机目录，修复后可重新读取", async () => {
    const view = await turn("m", [file(null, "secret")]);
    const object = path.join(turnReviewDirectory(dataRoot, sessionId), "objects", sha256Bytes(Buffer.from("secret")));
    await fs.writeFile(object, "damaged");
    const query = { sessionId, messageId: "m" };
    await expect(queryTurnReview(query)).rejects.toThrow(/^Turn review unavailable$/);
    await fs.writeFile(object, "secret");
    expect(await queryTurnReview(query)).toEqual(view);
  }, 30_000);

  it("分叉独立标记旧轮、无改动、损坏记录和后续仍有效的记录", async () => {
    sessions.appendMessage(sessionId, { id: "old", role: "assistant", parts: [{ type: "text", text: "old" }], createdAt: 1 });
    await turn("empty", []);
    await turn("broken", [file(null, "bad")]);
    const good = await turn("good", [file(null, "valid")]);
    const object = path.join(turnReviewDirectory(dataRoot, sessionId), "objects", sha256Bytes(Buffer.from("bad")));
    await fs.writeFile(object, "damaged");
    const child = (await sessions.forkSession(sessionId))!;
    const history = sessions.listMessages(child.id).filter((m) => m.role === "assistant");
    const views = await Promise.all(history.map((m) => queryTurnReview({ sessionId: child.id, messageId: m.id })));
    expect(views).toEqual([
      { state: "missing", inherited: true, issues: [], files: [] },
      { state: "recorded", inherited: true, issues: [], files: [] },
      { state: "recorded", inherited: true, issues: ["storage"], files: [] },
      { ...good, inherited: true },
    ]);
  }, 30_000);

  it("会话删除遇到快照占用时保留清理标记，下次启动重试且不复活会话", async () => {
    await turn("m", [file(null, "data")]);
    const dir = turnReviewDirectory(dataRoot, sessionId);
    const rm = fs.rm;
    const busy = vi.spyOn(fs, "rm").mockImplementation(async (target, options) => {
      if (target === path.join(dir, "objects")) throw Object.assign(new Error("busy"), { code: "EBUSY" });
      return rm(target, options);
    });
    await sessions.deleteAfterDispose(sessionId, async () => {});
    busy.mockRestore();
    expect(sessions.listSessions()).toEqual([]);
    expect((await fs.readdir(dataRoot)).some((entry) => entry.endsWith(".done"))).toBe(true);
    sessions.initSessionStore(dataRoot);
    await sessions.turnReviews()!.settled(sessionId);
    await expect(fs.lstat(dir)).rejects.toMatchObject({ code: "ENOENT" });
    expect(sessions.listSessions()).toEqual([]);
    expect((await fs.readdir(dataRoot)).some((entry) => entry.endsWith(".done"))).toBe(false);
  }, 30_000);

  it.each(["consumed", "queued", "reopened"])("引导切口不能携带切口后的整轮快照，排队升级仍保留前一轮 %s", async (mode) => {
    const parts = [{ type: "text" as const, text: "message" }];
    const prompt = { role: "user" as const, parts, createdAt: 0 };
    const answer = { role: "assistant" as const, parts, createdAt: 1 };
    sessions.appendMessage(sessionId, { id: "question", ...prompt });
    sessions.appendMessage(sessionId, { id: "turn", ...answer, streaming: true });
    sessions.appendMessage(sessionId, { id: "steer", ...prompt });
    const steerId = sessions.placeSteeredInput(sessionId);
    await saveTurnReview({ sessionId, routeId: "main", turnId: "turn", workspaceRoot, files: [file(null, "final")], issues: [] });
    sessions.updateMessage(sessionId, "turn", { streaming: false });
    if (mode === "queued") sessions.appendMessage(sessionId, { id: "queued", ...answer }, steerId);
    if (mode === "reopened") {
      await fs.appendFile(sessions.getSessionTranscriptPath(sessionId)!, encodeTurnV2("turn", "t", [
        prompt, answer, prompt,
      ]), "utf8");
      sessions.initSessionStore(dataRoot);
    }
    const messages = sessions.listMessages(sessionId);
    const cut = messages[2]!.id;
    const query = { sessionId, messageId: messages[1]!.id };
    expect((await queryTurnReview(query)).files).toHaveLength(1);
    const branch = (await sessions.forkSession(sessionId, { upToMessageId: cut }))!;
    const child = { sessionId: branch.id, messageId: sessions.listMessages(branch.id)[1]!.id };
    const retained = mode === "queued" ? 1 : 0;
    expect((await queryTurnReview(child)).files).toHaveLength(retained);
    expect((await queryTurnReview(query)).files).toHaveLength(1);
    sessions.truncateMessagesFrom(sessionId, cut);
    expect((await queryTurnReview(query)).files).toHaveLength(retained);
    await sessions.turnReviews()!.settled(sessionId);
    sessions.initSessionStore(dataRoot);
    const reply = sessions.listMessages(sessionId)[1]!;
    expect((await queryTurnReview({ sessionId, messageId: reply.id })).files).toHaveLength(retained);
  }, 30_000);

  it("删除归属标记后中断，只收尾已空的目录，未能证明归属的文件不动", async () => {
    const dir = turnReviewDirectory(dataRoot, sessionId);
    await fs.mkdir(dir, { recursive: true });
    const other = path.join(dir, "unknown");
    await fs.writeFile(other, "keep");
    await sessions.deleteAfterDispose(sessionId, async () => {});
    expect(await fs.readFile(other, "utf8")).toBe("keep");
    const hasPending = async () => (await fs.readdir(dataRoot)).some((entry) => entry.endsWith(".done"));
    expect(await hasPending()).toBe(true);
    await fs.unlink(other);
    sessions.initSessionStore(dataRoot);
    await sessions.turnReviews()!.settled(sessionId);
    expect(await hasPending()).toBe(false);
    await expect(fs.lstat(dir)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("受管目录外的文件不能通过链接读入、写入或随会话移除", async () => {
    const dir = path.join(dataRoot, "turn-review");
    await fs.symlink(workspaceRoot, dir, "junction");
    try {
      expect(await turn("m", [file(null, "secret")])).toEqual({ state: "recorded", issues: ["storage"], files: [] });
      await sessions.deleteAfterDispose(sessionId, async () => {});
      expect(await fs.readdir(workspaceRoot)).toEqual([]);
    } finally {
      await fs.unlink(dir);
    }
  });

  it("限制整个响应大小，超出后仍可看到所有文件名", async () => {
    const changes = Array.from({ length: 8 }, (_, i) => file(null, "答".repeat(81000), `回答-${i}.txt`));
    const view = await turn("long", changes);
    expect(view.issues).toEqual([]);
    expect(view.files).toHaveLength(8);
    expect(view.files.some((entry) => entry.kind === "large")).toBe(true);
    expect(view.files[0]?.hunks[0]?.after).toBe("答".repeat(81000));
    expect(Buffer.byteLength(JSON.stringify(view))).toBeLessThanOrEqual(1024 * 1024);
  }, 30_000);

  it("为区块动作和决定预留空间，先前已选择的文件保持可见且列表顺序不变", async () => {
    const text = (word: string) => Array.from({ length: 110 }, (_, i) => word + i + "\nkeep " + i + "\n").join("");
    const changes = Array.from({ length: 72 }, (_, i) => file(text("a"), text("b"), i + ".txt"));
    const history = await turn("many", changes);
    expect(history.files[0].hunks).toHaveLength(110);
    expect(history.files.at(-1)?.kind).toBe("large");
    const view = await queryTurnReview({ sessionId, messageId: "many" }, async (_query, record, raw) => ({
      ...raw, version: record.version,
      files: raw.files.map((item) => ({
        ...item, id: "x".repeat(43), status: "pending",
        hunks: item.hunks.map((hunk) => ({ ...hunk, id: "y".repeat(43), status: "accepted" })),
      })),
    }), async (record) => ({
      ...record, files: record.files.map((item, i) => i === changes.length - 1
        ? { ...item, hunkDecisions: [{ state: "accepted", ref: "prior" }] } : item),
    }));
    expect(view.files.map((item) => item.path)).toEqual(changes.map((item) => item.path));
    expect(Buffer.byteLength(JSON.stringify(view))).toBeLessThanOrEqual(1024 * 1024);
    expect(view.files.at(-1)?.hunks).toHaveLength(110);
    expect(view.issues).toEqual([]);
  }, 30_000);
});

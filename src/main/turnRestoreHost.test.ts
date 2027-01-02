import { afterEach, beforeEach, expect, it, vi } from "vitest";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { encodeTurnV2, staticSpineSuite } from "@innocenceharness/harness-electron";
import type { TurnReviewInputFile, TurnReviewIssue } from "@innocenceharness/task-workspace";
import * as sessions from "./sessions";
import { saveTurnReview } from "./turnReviewQuery";
import { createTurnRestoreHost, type TurnRestoreHost } from "./turnRestoreHost";

let data: string;
let root: string;
let cache: string;
let host: TurnRestoreHost;
let unavailable: boolean;
let sessionId: string;
const query = () => ({ sessionId, messageId: "turn" });
const read = (file = "a.txt") => fs.readFile(path.join(root, file), "utf8");
const write = (file: string, text: string) => fs.writeFile(path.join(root, file), text, "utf8");

beforeEach(async () => {
  data = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "turn-host-")));
  vi.spyOn(os, "homedir").mockReturnValue(path.join(data, "home"));
  root = path.join(data, "workspace");
  cache = path.join(data, "browser");
  await fs.mkdir(root);
  sessions.initSessionStore(data);
  sessionId = sessions.createSession({ workspaceRoot: root }).id;
  unavailable = false;
  host = createTurnRestoreHost({
    dataRoot: () => data, cacheRoot: () => cache, fallbackRoot: () => "", unavailable: () => unavailable,
    mode: () => "full", permissions: async () => staticSpineSuite().permissions, rules: () => [],
  });
  const parts = [{ type: "text" as const, text: "response" }];
  sessions.appendMessage(sessionId, { role: "assistant", id: "turn", createdAt: 1, parts, streaming: true });
  await write("a.txt", "new\n");
  await write("added.bin", "\0value");
  await saveTurnReview({
    sessionId, turnId: "turn", routeId: "main", workspaceRoot: root, issues: [],
    files: [
      { path: "a.txt", before: Buffer.from("old\r\n"), after: Buffer.from("new\n"), sources: ["edit"] },
      { path: "added.bin", before: null, after: Buffer.from("\0value"), sources: ["write"] },
    ],
  });
  await fs.appendFile(sessions.getSessionTranscriptPath(sessionId)!, encodeTurnV2("turn", "t", [{ role: "assistant", parts }]));
  sessions.updateMessage(sessionId, "turn", { streaming: false });
}, 30_000);

afterEach(async () => {
  await host?.dispose();
  vi.restoreAllMocks();
  await fs.rm(data, { recursive: true, force: true, maxRetries: 3 });
});

async function publish(workspaceRoot: string, messageId: string, files: TurnReviewInputFile[], issues: TurnReviewIssue[] = []) {
  sessions.getSession(sessionId)!.workspaceRoot = workspaceRoot;
  for (const file of files) {
    if (file.after === null) continue;
    const target = path.join(workspaceRoot, file.path);
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(target, file.after);
  }
  sessions.appendMessage(sessionId, { role: "assistant", id: messageId, createdAt: 3, parts: [], streaming: true });
  await saveTurnReview({ sessionId, turnId: messageId, routeId: "main", workspaceRoot, files, issues });
  sessions.updateMessage(sessionId, messageId, { streaming: false });
  return host.query({ sessionId, messageId });
}

function sample(name: string): TurnReviewInputFile {
  return { path: name, sources: ["write"], before: Buffer.from("sensitive"), after: Buffer.from("latest") };
}

it("无项目会话仍能在自己真实的暂存根中预览和批准整文件还原", async () => {
  const scratch = path.join(data, "home", ".innocence", "tmp", sessionId);
  const scope = { sessionId, messageId: "scratch" };
  await publish(scratch, scope.messageId, [sample("notes")]);
  sessions.getSession(sessionId)!.workspaceRoot = "";
  const view = await host.query(scope);
  expect(view.files[0].status).toBe("pending");
  const reply = await host.command(7, { ...scope, action: "prepare", version: view.version!, fileIds: [view.files[0].id!] });
  if (reply.state !== "approval") throw new Error("Expected approval");
  expect(await host.command(7, { ...scope, action: "answer", ticket: reply.ticket, approve: true })).toEqual({ state: "applied" });
  expect(await fs.readFile(path.join(scratch, "notes"), "utf8")).toBe("sensitive");
});

it("任务私有目录、默认目录和缓存中的旧快照不能读取、对照或签发写入", async () => {
  const targets = [
    path.join(data, "tasks/tasks/unit"), path.join(data, "home", ".innocence", "sessions"),
    path.join(data, "home", ".innocence", "tmp", "other"), path.join(cache, "local"),
  ];
  for (const [i, target] of targets.entries()) {
    const view = await publish(target, "blocked-" + i, [sample("task.json")]);
    expect(view.files).toEqual([]);
    expect(view.issues).toContain("ignored");
    expect(view.version).toBeUndefined();
    expect(JSON.stringify(view)).not.toContain("sensitive");
    expect(await fs.readFile(path.join(target, "task.json"), "utf8")).toBe("latest");
  }
});

it("父项目中只过滤受管目标，非私有路径仍可独立审批", async () => {
  cache = path.join(root, "local");
  const scope = { sessionId, messageId: "mixed" };
  const view = await publish(root, scope.messageId, [sample("local/cache.bin"), sample("ordinary.txt")]);
  expect(view.issues).toContain("ignored");
  expect(view.files.map((file) => file.path)).toEqual(["ordinary.txt"]);
  const reply = await host.command(7, { ...scope, action: "prepare", version: view.version!, fileIds: [view.files[0].id!] });
  expect(reply).toMatchObject({ state: "approval", files: [{ path: "ordinary.txt" }] });
  if (reply.state !== "approval") throw new Error();
  expect(await host.command(7, { ...scope, action: "answer", ticket: reply.ticket, approve: true })).toEqual({ state: "applied" });
  expect(await read("ordinary.txt")).toBe("sensitive");
  expect(await read("local/cache.bin")).toBe("latest");
});

it("签发后重新核对目标，改为缓存路径时旧的对照、预览和批准均失效", async () => {
  const scope = { sessionId, messageId: "changed" };
  const view = await publish(root, scope.messageId, [sample("reserved/x.txt")]);
  const target = { ...scope, version: view.version!, fileId: view.files[0].id! };
  const command = { ...scope, action: "prepare" as const, version: view.version!, fileIds: [target.fileId] };
  const reply = await host.command(7, command);
  if (reply.state !== "approval") throw new Error();
  cache = path.join(root, "reserved");
  expect((await host.command(7, { ...scope, action: "answer", ticket: reply.ticket, approve: true })).state).toBe("error");
  expect(await read("reserved/x.txt")).toBe("latest");
  expect((await host.command(7, command)).state).toBe("error");
  await write("reserved/x.txt", "private-current");
  expect((await host.command(7, { ...target, action: "compare" })).state).toBe("error");
});

it("响应超出预览预算仍可按整文件还原，原始捕获超限的轮次只能回看", async () => {
  const files: TurnReviewInputFile[] = Array.from({ length: 5 }, (_, i) => ({
    path: "file-" + i, sources: ["edit"],
    before: Buffer.alloc(112 * 1024, 65 + i), after: Buffer.alloc(112 * 1024, 97 + i),
  }));
  const scope = { sessionId, messageId: "preview-budget" };
  const view = await publish(root, scope.messageId, files);
  expect(view.issues).toEqual([]);
  expect(view.files.map((item) => item.kind)).toEqual(["text", "text", "text", "text", "large"]);
  expect(Buffer.byteLength(JSON.stringify(view))).toBeLessThanOrEqual(1024 * 1024);
  expect(view.files[4]).toMatchObject({ status: "pending", id: expect.any(String) });
  const approval = await host.command(7, { ...scope, action: "prepare", version: view.version!, fileIds: [view.files[4].id!] });
  if (approval.state !== "approval") throw new Error("Expected approval");
  expect(await host.command(7, { ...scope, action: "answer", ticket: approval.ticket, approve: true })).toEqual({ state: "applied" });
  const restored = await fs.readFile(path.join(root, "file-4"));
  expect(restored.byteLength).toBe(112 * 1024);
  expect(restored.equals(files[4].before!)).toBe(true);
  const limited = await publish(root, "capture-budget", files, ["limit"]);
  expect(limited.issues).toContain("limit");
  expect(limited.version).toBeUndefined();
  expect(limited.files.every((item) => !item.id)).toBe(true);
});

async function request() {
  const view = await host.query(query());
  expect(view.files.map((file) => file.status)).toEqual(["pending", "pending"]);
  const command = { ...query(), action: "prepare" as const, version: view.version!, fileIds: view.files.map((file) => file.id!) };
  const reply = await host.command(7, command);
  expect(reply).toMatchObject({ state: "approval", workspaceRoot: root, files: [
    { path: "a.txt", change: "modified" }, { path: "added.bin", change: "created" },
  ] });
  if (reply.state !== "approval") throw new Error("Expected an approval");
  expect(await read()).toBe("new\n");
  return { ...query(), action: "answer" as const, ticket: reply.ticket, approve: true };
}

it("真实主机逐次授权，取消和重复批准不生效，重启后仍保留历史差异和还原状态", async () => {
  const transcript = sessions.getSessionTranscriptPath(sessionId)!;
  const before = await fs.readFile(transcript);
  const rejected = await request();
  expect(await host.command(7, { ...rejected, approve: false })).toEqual({ state: "cancelled" });
  expect(await host.command(7, rejected)).toMatchObject({ state: "error" });
  expect(await read()).toBe("new\n");
  const answer = await request();
  const applying = host.command(7, answer);
  expect(host.busy(sessionId)).toBe(true);
  expect(await host.command(7, answer)).toEqual({ state: "error", reason: "stale" });
  expect(await applying).toEqual({ state: "applied" });
  expect(host.busy(sessionId)).toBe(false);
  expect(await read()).toBe("old\r\n");
  await expect(read("added.bin")).rejects.toMatchObject({ code: "ENOENT" });
  expect(await fs.readFile(transcript)).toEqual(before);
  sessions.initSessionStore(data);
  const view = await host.query({ sessionId, messageId: sessions.listMessages(sessionId)[0]!.id });
  expect(view.files.map((f) => f.status)).toEqual(["restored", "restored"]);
  expect(view.files[0]?.hunks).toMatchObject([{ before: "old\r\n", after: "new\n" }]);
  expect(await fs.readdir(path.join(data, "turn-review", "locks", "workspace"))).toEqual([]);
}, 30_000);

it("批准期间更新拒绝规则或手改最后一项，整批不写；会话失去资格时只读", async () => {
  const answer = await request();
  await fs.mkdir(path.join(root, ".innocence"));
  await write(".innocence/config.json", JSON.stringify({ permissions: { deny: ["Write(added.bin)"] } }));
  expect(await host.command(7, answer)).toMatchObject({ state: "error", reason: "denied" });
  expect(await read("added.bin")).toBe("\0value");
  await write(".innocence/config.json", "{}");
  const changed = await request();
  await write("added.bin", "manual");
  expect(await host.command(7, changed)).toMatchObject({ state: "error" });
  expect(await read()).toBe("new\n");
  expect(await read("added.bin")).toBe("manual");
  unavailable = true;
  expect((await host.query(query())).version).toBeUndefined();
  unavailable = false;
  sessions.getSession(sessionId)!.workspaceRoot = data;
  expect((await host.query(query())).version).toBeUndefined();
}, 30_000);

it("窗口撤销与分叉只读均不创建写操作，原会话工作区保持不变", async () => {
  const answer = await request();
  host.discard(7);
  expect(await host.command(7, answer)).toMatchObject({ state: "error" });
  const child = (await sessions.forkSession(sessionId))!;
  const scope = { sessionId: child.id, messageId: sessions.listMessages(child.id)[0]!.id };
  const history = await host.query(scope);
  expect(history.inherited).toBe(true);
  expect(history.version).toBeUndefined();
  expect(history.files.map((f) => f.id)).toEqual([undefined, undefined]);
  expect(await host.command(7, { ...answer, ...scope })).toMatchObject({ state: "error" });
  expect(await read()).toBe("new\n");
}, 30_000);

it("异步任务绑定与数据根迁移期间拒绝批准，未完成的还原也阻止这两类切换", async () => {
  const answer = await request();
  await host.transition("other", async () => {
    expect((await host.query(query())).version).toBeTruthy();
    await host.transition(sessionId, async () => {
      expect((await host.query(query())).version).toBeUndefined();
      expect((await host.command(7, answer)).state).toBe("error");
    });
  });
  expect(await read()).toBe("new\n");
  const next = await request();
  await expect(host.transition(undefined, async () => {
    expect((await host.command(7, next)).state).toBe("error");
    throw new Error("cancelled");
  })).rejects.toThrow("cancelled");
  const ready = await request();
  const applying = host.command(7, ready);
  let ran = false;
  const op = async () => { ran = true; };
  await expect(host.transition(sessionId, op)).rejects.toThrow();
  await expect(host.transition(undefined, op)).rejects.toThrow();
  expect(ran).toBe(false);
  expect(await applying).toEqual({ state: "applied" });
}, 30_000);

it("接受与重新审查写入本轮记录期间互斥，结束后释放且工作区始终不变", async () => {
  for (const action of ["accept", "reopen"] as const) {
    const view = await host.query(query());
    const command = { ...query(), action, version: view.version!, fileIds: [view.files[0].id!] };
    const updating = host.command(1, command);
    expect(host.busy(sessionId)).toBe(true);
    await expect(host.transition(sessionId, async () => {})).rejects.toThrow();
    expect(await host.command(2, command)).toEqual({ state: "error", reason: "stale" });
    expect(await updating).toEqual({ state: action === "accept" ? "accepted" : "reopened" });
    expect(host.busy(sessionId)).toBe(false);
    expect(await read()).toBe("new\n");
  }
}, 30_000);

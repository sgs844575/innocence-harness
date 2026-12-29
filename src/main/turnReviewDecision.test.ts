import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { encodeTurnV2, staticSpineSuite } from "@innocenceharness/harness-electron";
import type { TurnReviewQuery, TurnReviewView } from "../shared/turnReviewIpc";
import * as sessions from "./sessions";
import { copyAppDataEntries } from "./dataRoot";
import { saveTurnReview } from "./turnReviewQuery";
import { createTurnRestoreHost, type TurnRestoreHost } from "./turnRestoreHost";

let fixtureRoot: string;
let data: string;
let root: string;
let sessionId: string;
let host: TurnRestoreHost;
const text = (a: string, b: string, c: string) => "\uFEFF开头\r\n" + a + "\r\nkeep\n" + b + "\nkeep\r\n" + c;
const before = text("旧", "first", "旧");
const after = text("新", "second", "新");
const target = () => path.join(root, "note.txt");
const extra = () => path.join(root, "added.bin");
const read = () => fs.readFile(target(), "utf8");
const transcript = () => fs.readFile(sessions.getSessionTranscriptPath(sessionId)!);
const rules = (deny: string[]) => fs.writeFile(path.join(root, ".innocence/config.json"),
  JSON.stringify({ permissions: { deny } }), "utf8");
const query = (): TurnReviewQuery => ({ sessionId, messageId: sessions.listMessages(sessionId).at(-1)!.id });
const view = () => host.query(query());
const choose = (v: TurnReviewView, indices: number[], whole = false) => ({
  ...query(), version: v.version!, fileIds: whole ? [v.files[1].id!] : [],
  parts: [{ fileId: v.files[0].id!, hunkIds: indices.map((i) => v.files[0].hunks[i].id!) }],
});
const open = () => createTurnRestoreHost({
  dataRoot: () => data, fallbackRoot: () => "", unavailable: () => false,
  permissions: async () => staticSpineSuite().permissions, mode: () => "full", rules: () => [],
});

async function restart() {
  await host.dispose();
  sessions.initSessionStore(data);
  host = open();
  return view();
}

beforeEach(async () => {
  fixtureRoot = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "turn-decisions-")));
  data = path.join(fixtureRoot, "data");
  await fs.mkdir(data);
  root = path.join(fixtureRoot, "project");
  await fs.mkdir(path.join(root, ".innocence"), { recursive: true });
  sessions.initSessionStore(data);
  sessionId = sessions.createSession({ workspaceRoot: root }).id;
  host = open();
  await fs.writeFile(target(), after);
  await fs.writeFile(extra(), "\0new");
  const parts = [{ type: "text" as const, text: "Done" }];
  sessions.appendMessage(sessionId, { role: "assistant", id: "turn", createdAt: 1, parts, streaming: true });
  await saveTurnReview({
    sessionId, turnId: "turn", routeId: "main", workspaceRoot: root, issues: [],
    files: [
      { path: "note.txt", before: Buffer.from(before), after: Buffer.from(after), sources: ["edit"] },
      { path: "added.bin", before: null, after: Buffer.from("\0new"), sources: ["write"] },
    ],
  });
  await fs.appendFile(sessions.getSessionTranscriptPath(sessionId)!,
    encodeTurnV2("turn", new Date().toISOString(), [{ role: "assistant", parts }]));
  sessions.updateMessage(sessionId, "turn", { streaming: false });
}, 30_000);

afterEach(async () => {
  await host?.dispose();
  await fs.rm(fixtureRoot, { recursive: true, force: true, maxRetries: 3 });
}, 30_000);

it("手改冲突仍可接受，写权限被拒时只记录决定，重新审查不让旧操作重获授权", async () => {
  const old = await view();
  const pick = choose(old, [1], true);
  const pending = await host.command(5, { ...pick, action: "prepare" });
  if (pending.state !== "approval") throw new Error("Expected approval");
  const manual = after + "!";
  await fs.writeFile(target(), manual);
  await rules(["Write", "Edit"]);
  const history = await transcript();
  const stamp = await fs.stat(target(), { bigint: true });
  const v = await view();
  expect(v.files[0].status).toBe("conflict");
  expect(await host.command(6, { action: "accept", ...choose(v, [1], true) })).toEqual({ state: "accepted" });
  expect((await host.command(5, { ...query(), action: "answer", approve: true, ticket: pending.ticket })).state).toBe("error");
  const current = await view();
  expect(current.files[0].hunks[1]).toMatchObject({ status: "accepted", id: expect.any(String) });
  expect(current.files[1].status).toBe("accepted");
  expect(await host.command(6, { action: "reopen", ...choose(current, [1], true) })).toEqual({ state: "reopened" });
  expect((await view()).version).not.toBe(old.version);
  expect((await host.command(6, { ...pick, action: "accept" })).state).toBe("error");
  expect(await read()).toBe(manual);
  expect(await fs.readFile(extra(), "utf8")).toBe("\0new");
  expect(await fs.stat(target(), { bigint: true })).toMatchObject({ ino: stamp.ino, mtimeNs: stamp.mtimeNs });
  expect(await transcript()).toEqual(history);
}, 30_000);

it("一次批准包含整文件及分离区块，重启按已还原内容核对，后续手改仍受保护", async () => {
  const history = await transcript();
  const old = await view();
  const refs = old.files[0].hunks.map((item) => item.ref);
  expect(refs).toHaveLength(3);
  const reply = await host.command(2, { action: "prepare", ...choose(old, [2, 0], true) });
  expect(reply).toMatchObject({ state: "approval", files: [
    { path: "added.bin", change: "created" },
    { path: "note.txt", hunks: [{ index: 1, line: 2 }, { index: 3, line: 6 }] },
  ] });
  if (reply.state !== "approval") throw new Error();
  expect(await read()).toBe(after);
  expect(await host.command(2, { ...query(), action: "answer", ticket: reply.ticket, approve: true })).toEqual({ state: "applied" });
  const expected = text("旧", "second", "旧");
  expect(await read()).toBe(expected);
  await expect(fs.stat(extra())).rejects.toMatchObject({ code: "ENOENT" });
  const next = await restart();
  expect(next.files.map((f) => f.status)).toEqual(["pending", "restored"]);
  expect(next.files[0].hunks.map((h) => h.status)).toEqual(["restored", undefined, "restored"]);
  expect(next.files[0].hunks.map((h) => h.ref)).toEqual(refs);
  const invalid = { ...query(), action: "prepare" as const, version: next.version!, fileIds: [next.files[0].id!] };
  expect((await host.command(2, invalid)).state).toBe("error");
  const approval = await host.command(2, { action: "prepare", ...choose(next, [1]) });
  if (approval.state !== "approval") throw new Error();
  const manual = expected.replace("second", "manual");
  await fs.writeFile(target(), manual);
  const stale = await host.command(2, { ...query(), action: "answer", ticket: approval.ticket, approve: true });
  expect(stale).toEqual({ state: "error", reason: "conflict" });
  expect(await read()).toBe(manual);
  const changed = await view();
  expect(changed.files[0].status).toBe("conflict");
  const comparison = await host.command(2, {
    ...query(), action: "compare", version: changed.version!, fileId: changed.files[0].id!,
  });
  expect(comparison).toMatchObject({ state: "comparison", partial: true, hunks: [{ before: "second\n", after: "manual\n" }] });
  await fs.writeFile(target(), expected);
  const last = await host.command(2, { action: "prepare", ...choose(await view(), [1]) });
  if (last.state !== "approval") throw new Error();
  expect(await host.command(2, { ...query(), action: "answer", ticket: last.ticket, approve: true })).toEqual({ state: "applied" });
  expect(await read()).toBe(before);
  const done = await restart();
  expect(done.files[0].status).toBe("restored");
  expect(done.files[0].hunks.map((h) => h.ref)).toEqual(refs);
  expect(await transcript()).toEqual(history);
}, 30_000);

it("接受和分叉不绕过读取拒绝，分叉的历史差异不带决定和操作权", async () => {
  const pick = choose(await view(), [0]);
  await rules(["Read(note.txt)"]);
  expect((await host.command(8, { action: "accept", ...pick })).state).toBe("error");
  await rules([]);
  expect((await view()).version).toBe(pick.version);
  expect(await host.command(8, { action: "accept", ...pick })).toEqual({ state: "accepted" });
  const child = (await sessions.forkSession(sessionId))!;
  const copy = { sessionId: child.id, messageId: sessions.listMessages(child.id).at(-1)!.id };
  const v = await host.query(copy);
  expect(v.inherited).toBe(true);
  expect(v.version).toBeUndefined();
  expect(v.files[0].hunks).toHaveLength(3);
  expect(v.files[0].hunks.every((h) => !h.id && !h.status)).toBe(true);
  expect((await host.command(8, { action: "accept", ...pick, ...copy })).state).toBe("error");
  expect((await restart()).files[0].hunks[0].status).toBe("accepted");
  expect(await read()).toBe(after);
}, 30_000);

it("迁移往返保留混合决定，旧票据和旧标识不得在新根重放", async () => {
  const source = data;
  const accept = choose(await view(), [1]);
  expect(await host.command(1, { action: "accept", ...accept })).toEqual({ state: "accepted" });
  const first = await host.command(1, { action: "prepare", ...choose(await view(), [0]) });
  if (first.state !== "approval") throw new Error();
  expect(await host.command(1, { ...query(), action: "answer", ticket: first.ticket, approve: true }))
    .toEqual({ state: "applied" });
  const current = await view();
  const prepare = { action: "prepare" as const, ...choose(current, [2]) };
  const waiting = await host.command(1, prepare);
  if (waiting.state !== "approval") throw new Error();
  const destination = path.join(fixtureRoot, "moved");
  await host.transition(undefined, () => copyAppDataEntries(source, destination));
  data = destination;
  const moved = await restart();
  expect(moved.version).toBe(current.version);
  expect(moved.files[0].hunks.map((h) => h.status)).toEqual(["restored", "accepted", undefined]);
  expect((await host.command(1, prepare)).state).toBe("error");
  expect((await host.command(1, { ...query(), action: "answer", ticket: waiting.ticket, approve: true })).state).toBe("error");
  expect(await host.command(1, { action: "reopen", ...choose(moved, [1]) })).toEqual({ state: "reopened" });
  await host.transition(undefined, () => copyAppDataEntries(destination, source));
  data = source;
  const back = await restart();
  expect(back.version).not.toBe(current.version);
  expect(back.files[0].hunks.map((h) => h.status)).toEqual(["restored", undefined, undefined]);
  expect(await read()).toBe(text("旧", "second", "新"));
}, 30_000);

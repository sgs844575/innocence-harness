import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { DEFAULT_SETTINGS, encodeSessionMeta, encodeTurnV2, HarnessRuntime, staticSpineSuite } from "@innocenceharness/harness-electron";
import * as sessions from "./sessions";
import * as recovery from "./sessionMetaRecovery";
import { createBudgetHost, type BudgetHost } from "./budgetHost";
import { createBudgetStore } from "./budgetStore";

let root: string;
let id: string, file: string;
let budget: BudgetHost;
const target = () => ({ kind: "session" as const, id });
const lock = () => budget.update({ target: target(), expectedRevision: 0, policy: { warnAt: null, stopAt: 0 } });
const request = () => ({ sessionId: id, taskId: "", routeId: "main", messageId: "later", text: "Continue." });
beforeEach(() => {
  root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "budget-id-")));
  sessions.initSessionStore(root);
  id = sessions.createSession({ title: "Earlier", workspaceRoot: root }).id;
  file = sessions.getSessionTranscriptPath(id)!;
  budget = createBudgetHost({
    storage: () => createBudgetStore(root), sessionCreatedAt: sessions.durableSessionCreatedAt,
    automationCreatedAt: () => undefined, settings: () => DEFAULT_SETTINGS, closing: () => false, changed: vi.fn(),
  });
});
afterEach(async () => {
  vi.restoreAllMocks();
  await budget.dispose();
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 });
});

it("启动暂时读不到原件不能按缓存登记，首次保存前先恢复真实会话创建时间", async () => {
  fs.appendFileSync(file, encodeSessionMeta({ id, title: "Current", createdAt: 42 }, new Date().toISOString()));
  const open = fs.openSync;
  const block = vi.spyOn(fs, "openSync").mockImplementation((name, flags, mode) => {
    if (name === file) throw Object.assign(new Error("busy"), { code: "EBUSY" });
    return open(name, flags, mode);
  });
  sessions.initSessionStore(root);
  expect(sessions.getSession(id)?.createdAt).not.toEqual(42);
  expect(lock().ok).toBe(false);
  expect(fs.existsSync(path.join(root, "budgets.json"))).toBe(false);
  block.mockRestore();
  expect(lock().ok).toBe(true);
  expect(createBudgetStore(root).read().accounts[0]!.scope.createdAt).toBe(42);
  expect(sessions.requireSessionHistory(id).createdAt).toBe(42);
  await expect(budget.bind(request()).runInScope!(async () => budget.gate({
    ...DEFAULT_SETTINGS, activeProfileId: "p", activeModel: "m",
  }).begin())).rejects.toThrow();
});

it("旧会话没有自描述头时先补齐，再删去索引并改变修改时间仍保留原限额", () => {
  fs.writeFileSync(file, encodeTurnV2("turn", new Date().toISOString(), [
    { role: "user", parts: [{ type: "text", text: "Old" }] },
  ]), "utf8");
  sessions.initSessionStore(root);
  expect(lock().ok).toBe(true);
  fs.unlinkSync(path.join(root, "sessions.json"));
  fs.utimesSync(file, 900, 900);
  sessions.initSessionStore(root);
  expect(budget.get(target())).toMatchObject({ ok: true, budget: { blocked: "limit" } });
});

it("不可持久的身份不发模型请求，运行时正常走失败收尾", async () => {
  const record = sessions.getSession(id)!;
  const index = path.join(root, "sessions.json");
  fs.unlinkSync(file);
  fs.writeFileSync(index, JSON.stringify([{ id, title: "Old", createdAt: record.createdAt, updatedAt: record.updatedAt, messageCount: 0 }]));
  sessions.initSessionStore(root);
  expect(lock().ok).toBe(false);
  const onError = vi.fn();
  const chat = vi.fn(async function* () { yield { type: "text" as const, text: "Unexpected" }; });
  const runtime = new HarnessRuntime({
    settings: () => ({ ...DEFAULT_SETTINGS, workspaceRoot: root }), pluginsForSession: () => [],
    sessionSpine: staticSpineSuite, providerFactory: () => ({ id: "fixture", chat }),
    hooks: {
      onCompleted: vi.fn(), onError, onDelta() {}, onTool() {}, onThinking() {}, log() {}, askPermission: async () => "deny",
    },
  });
  try {
    await runtime.send(budget.bind(request()));
    expect(onError).toHaveBeenCalledExactlyOnceWith(id, "later", "Session identity unavailable");
    expect(chat).not.toHaveBeenCalled();
  } finally { await runtime.disposeAll(); }
});

it("运行中用旧备份替换原账本后，不能迁出较低的预算版本", async () => {
  expect(lock().ok).toBe(true);
  const ledger = path.join(root, "budgets.json");
  const old = fs.readFileSync(ledger);
  expect(budget.update({ target: target(), expectedRevision: 1, policy: { warnAt: 2, stopAt: 3 } }).ok).toBe(true);
  fs.writeFileSync(ledger, old);
  const migrate = vi.fn(async () => ({ ok: true }));
  expect(budget.canTransfer()).toBe(false);
  expect((await budget.migrate(migrate)).ok).toBe(false);
  expect(migrate).not.toHaveBeenCalled();
});

it.each(["budget", "history", "rename"])("已有核验标记仍从转录核对会话身份，先访问 %s 不会另开预算", async (first) => {
  const index = path.join(root, "sessions.json");
  const createdAt = sessions.getSession(id)!.createdAt;
  sessions.initSessionStore(root);
  expect(lock().ok).toBe(true);
  const rows = JSON.parse(fs.readFileSync(index, "utf8"));
  expect(rows[0].verified.size).toBe(fs.statSync(file).size);
  rows[0].createdAt = createdAt + 1;
  rows[0].workspaceRoot = root + "-earlier";
  fs.writeFileSync(index, JSON.stringify(rows), "utf8");
  const original = fs.readFileSync(file, "utf8");
  const notify = vi.fn();
  sessions.initSessionStore(root, notify);
  if (first === "history") sessions.listMessages(id);
  if (first === "rename") sessions.renameSession(id, "Revised");
  expect(budget.get(target())).toMatchObject({ ok: true, budget: { blocked: "limit", policy: { stopAt: 0 } } });
  expect(sessions.durableSessionCreatedAt(id)).toBe(createdAt);
  expect(sessions.getSession(id)?.workspaceRoot).toBe(root);
  expect(JSON.parse(fs.readFileSync(index, "utf8"))[0].createdAt).toBe(createdAt);
  if (first !== "rename") expect(fs.readFileSync(file, "utf8")).toBe(original);
  expect(notify).toHaveBeenCalledOnce();
  sessions.initSessionStore(root);
  await expect(budget.bind(request()).runInScope!(async () => budget.gate({
    ...DEFAULT_SETTINGS, activeProfileId: "p", activeModel: "m",
  }).begin())).rejects.toThrow();
  expect(createBudgetStore(root).read().accounts).toHaveLength(1);
});

it("缓存不一致时暂时无法重新核对，保留原件与限额，恢复后再读取", () => {
  const index = path.join(root, "sessions.json");
  sessions.initSessionStore(root);
  expect(lock().ok).toBe(true);
  const rows = JSON.parse(fs.readFileSync(index, "utf8"));
  rows[0].createdAt++;
  fs.writeFileSync(index, JSON.stringify(rows), "utf8");
  sessions.initSessionStore(root);
  const raw = fs.readFileSync(file, "utf8");
  const unavailable = vi.spyOn(recovery, "readTranscriptSummary").mockReturnValueOnce(undefined);
  expect(budget.get(target()).ok).toBe(false);
  expect(sessions.getSession(id)?.messagesLoaded).toBe(false);
  unavailable.mockRestore();
  expect(budget.get(target())).toMatchObject({ ok: true, budget: { blocked: "limit" } });
  expect(fs.readFileSync(file, "utf8")).toEqual(raw);
});

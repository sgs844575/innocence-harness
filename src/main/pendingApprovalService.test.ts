import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { staticSpineSuite, type PermissionAsk } from "@innocenceharness/harness-electron";
import type { PermissionMode } from "@innocenceharness/harness-permissions";
import type { ApprovalLease } from "./approvalLifecycle";
import type { PendingRecoveryRef } from "../shared/pendingRecoveryIpc";
import { createPendingApprovalService } from "./pendingApprovalService";
import type { ApprovalProofPorts } from "./pendingApprovalProof";
import { createSession, initSessionStore, getSessionTranscriptPath, pendingInputs, archiveSession } from "./sessions";

let dir: string, root: string, data: string, sessionId: string, file: string;
let mode: PermissionMode;
let ready: boolean;
const turnId = "msg1";
const live = () => true;
const content = "after\n";
const args = { path: "file.md", content };
const request: PermissionAsk = {
  call: {
    toolName: "Write", invocationId: "inv_1", toolCallId: "call_1", args,
    resource: { action: "write", kind: "path", scope: "file.md" },
  },
  origin: { kind: "main", routeId: "main" }, requestId: "live",
};

function service(overrides: Partial<ApprovalProofPorts> = {}) {
  return createPendingApprovalService({
    dataRoot: () => data, closing: () => false, available: live, running: () => false, changed: vi.fn(),
    mode: () => mode, rules: () => [], permissions: async () => staticSpineSuite().permissions,
    planner: async () => (_tool, call) => Buffer.from(call.content as string),
    resolve: () => ({ routeId: "main", taskId: "", workspaceRoot: root, recoverable: ready }),
    ordered: (_id, fn) => fn(),
    ...overrides,
  });
}

async function record(scope = request, manual = true, whileOpen?: (app: ReturnType<typeof service>, lease: ApprovalLease) => Promise<void>) {
  const app = service();
  const history = getSessionTranscriptPath(sessionId)!;
  const tool = { type: "toolCall", id: scope.call.toolCallId, invocationId: scope.call.invocationId, toolName: scope.call.toolName, args: scope.call.args };
  await fs.appendFile(history, JSON.stringify({ type: "turn-v2", at: new Date().toISOString(), turnId, messages: [
    { role: "user", parts: [{ type: "text", text: "Update file." }] }, { role: "assistant", parts: [tool] },
  ] }) + "\n");
  const open = () => app.lifecycle.open(sessionId, turnId, { ...scope, workspaceRoot: root });
  let ticket: Awaited<ReturnType<typeof open>>;
  if (manual) {
    await app.run({ sessionId, routeId: "main", taskId: "", messageId: turnId, text: "Update file." }, async () => {
      ticket = await open();
      if (whileOpen) await whileOpen(app, ticket!);
    });
  } else ticket = await open();
  if (!whileOpen) expect(await app.list(sessionId, { ok: true, items: [] })).toEqual({ ok: true, items: [] });
  return { app, lease: ticket! };
}

async function restart() {
  initSessionStore(data);
  const app = service();
  const listed = await app.list(sessionId, { ok: true, items: [] });
  if (!listed.ok || !listed.approvals?.length) throw new Error("Missing approval");
  const item = listed.approvals[0]!;
  const ref: PendingRecoveryRef = { sessionId, id: item.id, version: item.version };
  return { app, item, ref, review: () => app.command(12, { ...ref, action: "review" }, live) };
}

beforeEach(async () => {
  dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "recover-file-")));
  root = path.join(dir, "workspace");
  data = path.join(dir, "data");
  await fs.mkdir(root);
  file = path.join(root, "file.md");
  await fs.writeFile(file, "before\n");
  mode = "ask";
  ready = true;
  initSessionStore(data);
  sessionId = createSession({ workspaceRoot: root }).id;
});
afterEach(async () => {
  await pendingInputs()?.settled();
  vi.restoreAllMocks();
  await fs.rm(dir, { recursive: true, force: true, maxRetries: 3 });
});

it.each(["shutdown", "crash"] as const)("原请求因 %s 中断，核对本身不写文件，仅用户指定的原件可批准一次", async (kind) => {
  const { lease } = await record();
  if (kind === "shutdown") expect(await lease.settle("shutdown")).toBe(true);
  const { app, item, ref, review } = await restart();
  expect(item.reason).toBeUndefined();
  expect(item).toMatchObject({ source: "main", tool: "Write", path: args.path, change: "replace" });
  expect(JSON.stringify(item)).not.toContain("after");
  const preview = await review();
  if (!preview.ok || preview.action !== "review") throw new Error(JSON.stringify(preview));
  expect(preview.changes).toEqual([{ oldStart: 1, newStart: 1, before: "before\n", after: content }]);
  expect(await fs.readFile(file, "utf8")).toBe("before\n");
  const approval = { ...ref, action: "approve" as const, ticket: preview.ticket };
  expect((await app.command(11, approval, live)).ok).toBe(false);
  expect((await app.command(12, { ...approval, path: "other" } as typeof approval, live)).ok).toBe(false);
  const outcomes = await Promise.all([app.command(12, approval, live), app.command(12, approval, live)]);
  expect(outcomes.filter((r) => r.ok)).toEqual([{ ok: true, action: "applied" }]);
  expect(await fs.readFile(file, "utf8")).toBe(content);
  expect(await pendingInputs()!.approvals.list(sessionId)).toEqual([]);
  expect((await app.command(12, approval, live)).ok).toBe(false);
}, 30_000);

it.each(["allow", "deny", "cancel"] as const)("原决定 %s 不允许重新授权", async (kind) => {
  await record(request, true, async (app, lease) => {
    expect(await lease.settle(kind)).toBe(true);
    expect(await lease.settle("shutdown")).toBe(false);
    if (kind === "allow") {
      const { item, review } = await restart();
      expect(item.reason).toBe("uncertain");
      expect((await review()).ok).toBe(false);
      app.lifecycle.finished!(sessionId, turnId, "inv_1");
      await pendingInputs()!.settled();
    }
  });
  expect(await pendingInputs()!.approvals.list(sessionId)).toEqual([]);
});

it.each(["main", "subagent"] as const)("人工回合已结束才到达的 %s 许可不再放行，记录只供核查", async (kind) => {
  const scope = structuredClone(request);
  if (kind === "subagent") scope.origin = { kind, childId: "child", routeId: "main" };
  const { app, lease } = await record(scope);
  expect(await lease.settle("allow")).toBe(false);
  expect(await app.list(sessionId, { ok: true, items: [] })).toMatchObject({ approvals: [{ reason: "uncertain" }] });
  expect((await restart()).item.reason).toBe("uncertain");
});

it("登记被撤回后，存储的最终发布检查不遗留任何等待记录", async () => {
  const app = service();
  const store = pendingInputs()!.approvals;
  const begin = store.begin;
  let current = true;
  vi.spyOn(store, "begin").mockImplementationOnce((...params) => {
    current = false;
    return begin(...params);
  });
  await expect(app.lifecycle.open(sessionId, turnId, { ...request, workspaceRoot: root }, () => current)).rejects.toThrow();
  expect(await store.list(sessionId)).toEqual([]);
  expect(store.begin).toHaveBeenCalledOnce();
});

it.each(["allow", "shutdown"] as const)("父轮仍在运行时子代理的 %s 独立结算，不等待父工具结果", async (kind) => {
  const sub = structuredClone(request);
  sub.origin = { kind: "subagent", childId: "child", routeId: "main" };
  await record(sub, true, async (_app, lease) => {
    expect(await lease.settle(kind)).toBe(true);
  });
  if (kind === "shutdown") {
    const { item } = await restart();
    expect(item).toMatchObject({ source: "subagent", reason: "origin" });
  } else expect(await pendingInputs()!.approvals.list(sessionId)).toEqual([]);
});

it("会话切换或策略修改后切回原值也必须重新核对", async () => {
  await record();
  const { app, ref, review } = await restart();
  for (const scope of [sessionId, undefined]) {
    const preview = await review();
    if (!preview.ok || preview.action !== "review") throw new Error("missing");
    app.invalidate(scope);
    const answer = { ...ref, ticket: preview.ticket, action: "approve" as const };
    expect(await app.command(12, answer, live)).toEqual({ ok: false, reason: "stale" });
    expect(await fs.readFile(file, "utf8")).toBe("before\n");
  }
});

it("清单按原始参数检查新增的运行时拒绝，不能核实内置来源也不显示可审批", async () => {
  await record();
  initSessionStore(data);
  const inspect = async (options: Partial<ApprovalProofPorts>) =>
    service(options).list(sessionId, { ok: true, items: [] });
  const denied = await inspect({ rules: () => [{
    name: "current", match: (call) => call.args.content === content ? "deny" : "skip",
  }] });
  expect(denied).toMatchObject({ approvals: [{ reason: "denied" }] });
  expect(await inspect({ planner: async () => null })).toMatchObject({ approvals: [{ reason: "unsupported" }] });
  expect((await restart()).item.reason).toBeUndefined();
  expect(await fs.readFile(file, "utf8")).toBe("before\n");
});

it("取消、重开、跨文档和明确拒绝均撤票，拒绝不修改文件", async () => {
  await record();
  const { app, ref, review } = await restart();
  const preview = await review();
  if (!preview.ok || preview.action !== "review") throw new Error("missing");
  const answer = { ...ref, ticket: preview.ticket };
  expect(await app.command(12, { ...answer, action: "cancel" }, live)).toEqual({ ok: true, action: "cancelled" });
  expect((await app.command(12, { ...answer, action: "approve" }, live)).ok).toBe(false);
  const next = await review();
  if (!next.ok || next.action !== "review") throw new Error("missing");
  app.discard(12);
  expect((await app.command(12, { ...ref, ticket: next.ticket, action: "approve" }, live)).ok).toBe(false);
  expect(await app.command(12, { ...ref, action: "reject" }, live)).toEqual({ ok: true, action: "denied" });
  expect(await pendingInputs()!.approvals.list(sessionId)).toEqual([]);
  expect(await fs.readFile(file, "utf8")).toBe("before\n");
});

it.each(["bytes", "mode", "rules", "route", "archive", "transcript"] as const)("预览后 %s 改变不写入，旧票据不可重用", async (reason) => {
  await record();
  const { app, ref, review } = await restart();
  const preview = await review();
  if (!preview.ok || preview.action !== "review") throw new Error("missing");
  if (reason === "bytes") await fs.writeFile(file, "manual\n");
  if (reason === "mode") mode = "full";
  if (reason === "rules") {
    await fs.mkdir(path.join(root, ".innocence"));
    await fs.writeFile(path.join(root, ".innocence/config.json"), JSON.stringify({ permissions: { deny: ["Write"] } }));
    expect(await app.list(sessionId, { ok: true, items: [] })).toMatchObject({ approvals: [{ reason: "denied" }] });
  }
  if (reason === "route") ready = false;
  if (reason === "archive") archiveSession(sessionId, true);
  if (reason === "transcript") await fs.appendFile(getSessionTranscriptPath(sessionId)!, "damaged");
  const answer = { ...ref, ticket: preview.ticket, action: "approve" as const };
  expect((await app.command(12, answer, live)).ok).toBe(false);
  expect(await app.command(12, answer, live)).toEqual({ ok: false, reason: "stale" });
  expect(await fs.readFile(file, "utf8")).toBe(reason === "bytes" ? "manual\n" : "before\n");
});

it.each(["automation", "subagent", "unsupported"] as const)("来源为 %s 只可移除，列表不泄露参数", async (kind) => {
  const input = structuredClone(request);
  if (kind === "subagent") input.origin = { kind: "subagent", childId: "c", routeId: "main" };
  if (kind === "unsupported") input.call.toolName = "Other";
  await record(input, kind !== "automation");
  const { app, ref, item, review } = await restart();
  expect(item.reason).toBeTruthy();
  expect(item.path).toBeUndefined();
  expect((await review()).ok).toBe(false);
  expect(await app.command(12, { ...ref, action: "remove" }, live)).toEqual({ ok: true, action: "removed" });
  expect(await fs.readFile(file, "utf8")).toBe("before\n");
});


it.each(["cancel", "change", "permission"] as const)("持久认领后但尚未替换时 %s 仍阻止写入，已认领请求不会重投", async (kind) => {
  await record();
  const { app, ref, review } = await restart();
  const preview = await review();
  if (!preview.ok || preview.action !== "review") throw new Error("missing");
  const approvals = pendingInputs()!.approvals;
  const claim = approvals.claim;
  const answer = { ...ref, ticket: preview.ticket };
  vi.spyOn(approvals, "claim").mockImplementationOnce(async (...params) => {
    const item = await claim(...params);
    expect(item?.state).toBe("claimed");
    if (kind === "cancel") await app.command(12, { ...answer, action: "cancel" }, live);
    if (kind === "change") await fs.writeFile(file, "changed\n");
    if (kind === "permission") mode = "plan";
    return item;
  });
  expect((await app.command(12, { ...answer, action: "approve" }, live)).ok).toBe(false);
  expect(await fs.readFile(file, "utf8")).toBe(kind === "change" ? "changed\n" : "before\n");
  const latest = await restart();
  expect(latest.item.reason).toBe("uncertain");
  expect(await latest.review()).toEqual({ ok: false, reason: "uncertain" });
  expect((await fs.readdir(root)).filter((name) => name.endsWith(".tmp"))).toEqual([]);
}, 30_000);

it("同一记录在两个窗口完成核对后只有一份决定能写入，缺少父目录的新文件同样受保护", async () => {
  const input = structuredClone(request);
  input.call.resource.scope = "new/dir/sample.txt";
  input.call.args.path = input.call.resource.scope;
  await record(input);
  const { app, ref, review } = await restart();
  const first = await review();
  const second = await app.command(13, { ...ref, action: "review" }, live);
  if (!first.ok || first.action !== "review" || !second.ok || second.action !== "review") throw new Error("missing");
  const one = await app.command(12, { ...ref, action: "approve", ticket: first.ticket }, live);
  expect(one).toEqual({ ok: true, action: "applied" });
  expect((await app.command(13, { ...ref, action: "approve", ticket: second.ticket }, live)).ok).toBe(false);
  expect(await fs.readFile(path.join(root, input.call.resource.scope), "utf8")).toBe(content);
  expect(await fs.readFile(file, "utf8")).toBe("before\n");
}, 30_000);

it("只有原窗口可使用本次预览，用户关闭窗口或切到另一条核对后不能再批准", async () => {
  await record();
  const { app, ref, review } = await restart();
  const first = await review();
  const second = await review();
  if (!first.ok || first.action !== "review" || !second.ok || second.action !== "review") throw new Error("missing");
  expect(second.ticket).not.toBe(first.ticket);
  expect((await app.command(12, { ...ref, action: "approve", ticket: first.ticket }, live)).ok).toBe(false);
  app.dispose();
  expect((await app.command(12, { ...ref, action: "approve", ticket: second.ticket }, live)).ok).toBe(false);
  expect(await fs.readFile(file, "utf8")).toBe("before\n");
});

import { afterEach, describe, expect, it, vi } from "vitest";
import { createAskPlugin, createAskUserTool } from "@innocenceharness/plugin-ask";
import { AgentSession, staticSpineSuite } from "@innocenceharness/harness-electron";
import type { ToolContext } from "@innocenceharness/harness-tools";
import type { PermissionOrigin, Session } from "../shared/ipc";
import type { PendingRequestRef } from "../shared/pendingRequestsIpc";
import { cancelPendingQuestions, createAskUserPort, type AskUserPortDeps } from "./askUserPort";
import { createPendingRequestsHost } from "./pendingRequestsHost";
import { createRuntimeHooks, cancelPendingAsks, type PendingPermissionRegistry } from "./runtimeHooks";
import type { ApprovalLifecycle } from "./approvalLifecycle";

vi.mock("./appWindow", () => ({ getMainWindow: () => undefined }));
vi.mock("./sessions", () => ({ updateMessage: vi.fn(), sessionSubagentHistoryFile: () => null }));
vi.mock("./logger", () => ({ logger: { warn: vi.fn() } }));
afterEach(() => { vi.useRealTimers(); });

function sample(id: string, aux?: boolean): Session {
  return { id, createdAt: 1, updatedAt: 3, title: "Notes", messageCount: 2, workspaceRoot: "D:\\private\\Project", aux };
}

const questions = Array.from({ length: 4 }, (_, index) => ({
  question: "secret question " + index, options: [{ label: "private choice" }],
}));
const flush = async () => { await Promise.resolve(); await Promise.resolve(); };

function setup(lifecycle?: ApprovalLifecycle) {
  const pendingAsks: PendingPermissionRegistry = new Map();
  const records = new Map([["one", sample("one")], ["two", sample("two", true)]]);
  const archived = new Set<string>();
  const changed = vi.fn();
  const session = vi.fn((id: string) => records.get(id));
  const send = vi.fn();
  const sendSettled = vi.fn();
  const deps: AskUserPortDeps = {
    pendingQuestions: new Map(), askQueues: new Map(), send, sendSettled, questionAutoContinue: () => false,
  };
  const requests = createPendingRequestsHost({
    pendingAsks, pendingQuestions: deps.pendingQuestions, changed, session, archived: (id) => archived.has(id),
  });
  deps.requests = requests;
  const hooks = createRuntimeHooks(pendingAsks, undefined, undefined, undefined, undefined, lifecycle, requests);
  const permission = (requestId: string, origin?: PermissionOrigin, id = "one") =>
    hooks.askPermission(id, "hidden-message", { requestId, origin, call: {
      toolName: "Write", args: { command: "private command", content: "secret diff" },
      resource: { action: "write", kind: "path", scope: "secret" },
    } });
  const question = (id = "one", routeId = "main", taskId?: string) =>
    createAskUserPort(deps, { sessionId: id, routeId, taskId });
  const receipt = (invocationId: string, origin: PermissionOrigin | undefined, sessionId = "one", messageId = "turn") =>
    hooks.onPermission!(sessionId, messageId, {
      type: "permission", id: "same", invocationId, toolName: "ask_user", origin,
      resolution: { decision: "allow", via: "allowRule" },
    });
  function answerAll() {
    for (const id of records.keys()) {
      cancelPendingAsks(pendingAsks, id);
      cancelPendingQuestions(deps.pendingQuestions, id);
    }
  }
  return { ...deps, requests, records, archived, session, send, sendSettled, changed, pendingAsks,
    permission, question, receipt, hooks, answerAll };
}

describe("实时请求清单", () => {
  it("无窗口时两项审批与四问一张卡都可定位，只从真实会话取脱敏行", async () => {
    const f = setup();
    const one = f.permission("p1", { kind: "main", routeId: "main" });
    const two = f.permission("p2", { kind: "main", routeId: "worker", taskId: "task" });
    const first = f.question()(questions);
    const queued = f.question()(questions);
    await flush();
    const snapshot = f.requests.list();
    expect(snapshot.items).toHaveLength(3);
    expect(snapshot.items.map(row => [row.kind, row.source, row.serial])).toEqual([
      ["permission", "main", 1], ["permission", "task", 2], ["question", "unknown", 3],
    ]);
    expect(snapshot.items.every(row => row.title === "Notes" && row.project === "Project" && row.surface === "chat")).toBe(true);
    expect(JSON.stringify(snapshot)).not.toMatch(/private|secret|hidden-message|Write|ask_user|command|questions|answers/);
    expect(f.session.mock.calls.every(([id]) => id === "one")).toBe(true);
    expect(f.send).toHaveBeenCalledOnce();
    expect(f.send.mock.calls[0]![0].questions).toHaveLength(4);
    const old = snapshot.items[0]!;
    expect(f.requests.locate(old)).toEqual({ ok: true, revision: snapshot.revision, item: old });
    expect(f.pendingAsks.size).toBe(2);
    f.pendingAsks.get("p1")!.finish("allow");
    expect(await one).toBe("allow");
    expect(f.requests.locate(old)).toEqual({ ok: false, reason: "expired" });
    expect(f.requests.list().items.map(row => row.serial)).toEqual([2, 3]);
    f.pendingQuestions.values().next().value!.finish(null);
    await first;
    await flush();
    expect(f.requests.list().items.map(row => row.serial)).toEqual([2, 4]);
    f.answerAll();
    await Promise.all([two, queued]);
    expect(f.requests.list().items).toEqual([]);
  });

  it("旧快照、伪造引用、同个请求号重建和同名会话不可互换，元数据只在变化时通知", async () => {
    const f = setup();
    const first = f.permission("id", { kind: "background", routeId: "main" }, "two");
    const { items: [row], revision } = f.requests.list();
    expect(row).toMatchObject({ source: "background", surface: "aux", archived: false });
    f.requests.refresh();
    expect(f.changed).toHaveBeenCalledOnce();
    row!.title = "spoof";
    expect(f.requests.list().items[0]!.title).toBe("Notes");
    for (const patch of [{ serial: 8 }, { sessionId: "one" }, { kind: "question" }, { requestId: "different" }]) {
      expect(f.requests.locate({ ...row, ...patch } as PendingRequestRef)).toMatchObject({ ok: false, reason: "expired" });
    }
    f.records.get("two")!.title = "New title";
    f.archived.add("two");
    f.requests.refresh();
    expect(f.requests.list()).toMatchObject({ revision: revision + 1, items: [{ title: "New title", archived: true, serial: row!.serial }] });
    expect(f.requests.locate(row!)).toEqual({ ok: false, reason: "archived" });
    expect(f.pendingAsks.size).toBe(1);
    f.archived.clear();
    cancelPendingAsks(f.pendingAsks, "two");
    await first;
    const next = f.permission("id", { kind: "teammate", routeId: "worker", taskId: "work" }, "two");
    const second = f.requests.list().items[0]!;
    expect(second).toMatchObject({ source: "teammate", serial: row!.serial + 1 });
    expect(f.requests.locate(row!)).toEqual({ ok: false, reason: "expired" });
    f.records.get("two")!.createdAt++;
    expect(f.requests.locate(second)).toMatchObject({ ok: false, reason: "expired" });
    f.pendingAsks.get("id")?.finish("allow");
    expect(await next).toBe("deny");
  });

  it("未完成持久登记的审批不进入清单，会话被替换时不再发卡", async () => {
    let finish!: () => void;
    const f = setup({ closing: () => false, open: () => new Promise(resolve => { finish = () => resolve(undefined); }) });
    const result = f.permission("pending");
    expect(f.requests.list()).toEqual({ revision: 0, items: [] });
    f.records.get("one")!.createdAt++;
    finish();
    await flush();
    expect(f.pendingAsks.size).toBe(0);
    expect(f.changed).not.toHaveBeenCalled();
    expect(await result).toBe("deny");
  });

  it("读取异常有别于空清单，通知失败不阻塞挂起和撤回", async () => {
    const f = setup();
    f.changed.mockImplementation(() => { throw new Error("window closed"); });
    const result = f.permission("p");
    const initial = f.requests.list();
    const fail = () => { throw new Error("private filesystem location"); };
    f.session.mockImplementationOnce(fail);
    expect(() => f.requests.list()).toThrow("Pending requests unavailable");
    f.session.mockImplementationOnce(fail);
    expect(f.requests.locate(initial.items[0]!)).toEqual({ ok: false, reason: "unavailable" });
    expect(f.requests.list().items).toEqual(initial.items);
    f.answerAll();
    expect(await result).toBe("deny");
    f.requests.dispose();
    expect(f.requests.locate(initial.items[0]!)).toEqual({ ok: false, reason: "unavailable" });
  });
});

describe("提问归属与取消", () => {
  it("真实会话派生子代理等待人答，中止实际子代理后撤下原卡，同一端口继续处理父路由", async () => {
    const f = setup();
    const route = { sessionId: "one", routeId: "work", taskId: "task" };
    const asked = new Set<string>();
    let childId = "";
    const host = await AgentSession.create({
      workspaceRoot: "D:/Project", spine: staticSpineSuite(),
      permission: { mode: "ask", decider: { ask: async () => "deny" } },
      permissionEvent: (event) => f.hooks.onPermission!("one", "turn", event),
      lifecycle: { emit(event) {
        if (event.status === "started") childId = event.childId;
        f.hooks.onSubagentLifecycle!(event);
      } },
      plugins: [createAskPlugin({ askUser: f.question("one", "work", "task") })],
      provider: {
        id: "question-probe",
        async *chat(request) {
          const key = request.system ?? "";
          if (asked.has(key)) yield { type: "text", text: "Done." };
          else {
            asked.add(key);
            yield { type: "toolCall", id: "same", toolName: "ask_user", args: { questions } };
          }
        },
      },
    });
    try {
      const card = new Promise<void>(resolve => f.send.mockImplementationOnce(() => resolve()));
      const child = host.spawner.run({
        systemPrompt: "Child", prompt: "Ask for a choice.", tools: ["ask_user"], description: "Collect a choice",
        parentScope: { ...route, toolName: "Task", invocationId: "spawn" },
      });
      await Promise.race([card, child]);
      expect(childId).not.toBe("");
      expect(f.requests.list().items).toMatchObject([{ source: "subagent", sessionId: "one", childId, taskId: "task" }]);
      expect(host.cancelSubagent(childId)).toBe(true);
      await child.catch(() => {});
      expect(f.requests.list().items).toEqual([]);
      const published = new Promise<void>(resolve => f.send.mockImplementationOnce(() => resolve()));
      const parent = host.run("Ask for a decision.", undefined, route, { kind: "main", routeId: "work", taskId: "task" });
      await Promise.race([published, parent]);
      expect(f.requests.list().items).toMatchObject([{ source: "task", taskId: "task", routeId: "work" }]);
      f.answerAll();
      await parent;
      expect(f.sendSettled).toHaveBeenCalledTimes(2);
    } finally {
      f.answerAll();
      await host.dispose();
    }
  });

  it("真实工具按调用与会话绑定执行人，入队前冻结，取消子代理不影响已排队的队友", async () => {
    const f = setup();
    const ask = f.question("one", "work", "task");
    const tool = createAskUserTool({ askUser: ask });
    const controller = new AbortController();
    const origin: PermissionOrigin = { kind: "subagent", childId: "child", routeId: "work", taskId: "task" };
    const ctx = (invocationId: string, signal: AbortSignal) => ({
      scope: { sessionId: "one", routeId: "work", taskId: "task", toolName: "ask_user", invocationId }, signal,
    } as ToolContext);
    f.receipt("first", origin, "one", "parent-a");
    f.receipt("second", { kind: "teammate", routeId: "work", taskId: "task" }, "one", "parent-b");
    const child = tool.execute({ questions }, ctx("first", controller.signal));
    const mate = tool.execute({ questions }, ctx("second", new AbortController().signal));
    origin.childId = "unrelated";
    f.receipt("second", { kind: "main" }, "two", "other");
    await flush();
    expect(f.send.mock.calls[0]![0]).toMatchObject({ messageId: "parent-a", origin: { childId: "child" } });
    expect(f.send.mock.calls[0]![0]).not.toHaveProperty("invocationId");
    expect(f.requests.list().items).toMatchObject([{ source: "subagent", childId: "child", taskId: "task" }]);
    controller.abort();
    await expect(child).rejects.toMatchObject({ name: "AbortError" });
    await flush();
    const second = f.send.mock.calls[1]![0];
    expect(second).toMatchObject({ messageId: "parent-b", origin: { kind: "teammate", routeId: "work" } });
    expect(f.requests.list().items).toMatchObject([{ source: "teammate", serial: 2 }]);
    f.pendingQuestions.get(second.requestId)!.finish(null);
    await mate;
    const repeated = ask(questions, ctx("second", new AbortController().signal));
    await flush();
    expect(f.requests.list().items).toMatchObject([{ source: "unknown" }]);
    f.answerAll();
    await repeated;
  });

  it("未执行便返回的工具不保留归属，其他会话和已完成主轮不清除独立子代理", async () => {
    const f = setup();
    f.receipt("id", { kind: "main" });
    f.hooks.onTool("one", "turn", { type: "toolResult", toolCallId: "same", invocationId: "id", content: "", durationMs: 0 });
    const call = { scope: { toolName: "ask_user", sessionId: "one", invocationId: "id" }, signal: new AbortController().signal };
    const result = f.question()(questions, call);
    f.receipt("id", { kind: "subagent", childId: "child" }, "two");
    f.hooks.onCompleted("two", "turn", { aborted: false, finishReason: "stop" });
    const other = f.question("two")(questions, { ...call, scope: { ...call.scope, sessionId: "two" } });
    await flush();
    expect(f.requests.list().items.map(row => row.source)).toEqual(["unknown", "subagent"]);
    f.answerAll();
    await Promise.all([result, other]);
  });
});

it("自动标题、后台提示首行、后续改名与项目简称不外泄敏感片段", async () => {
  const f = setup();
  const pending = f.permission("p1", { kind: "main" });
  const background = f.permission("p2", { kind: "background" }, "two");
  try {
    for (const sample of [
      "access_token: demo", "refresh_token: demo", '{"apiKey":"demo"}', '{"password":"demo"}',
      "accessToken: demo", "Bearer demo", "clientSecret: demo", "令牌：demo",
      "token=demo-secret", "Authorization: Bearer demo-secret", "位置：/private/a",
      "Read C:\\workspace\\notes", "https://example.test/login", "diff --file report", "@@ -1 +1 @@",
      "echo private > result", "API_KEY: private", "密码：private", "cmd --dry-run private",
    ]) {
      f.records.get("one")!.title = sample;
      f.records.get("two")!.title = "后台：" + sample;
      f.records.get("two")!.workspaceRoot = "D:/project/token=demo-secret";
      const snapshot = f.requests.list();
      expect(snapshot.items).toHaveLength(2);
      for (const item of snapshot.items) {
        expect(item.title).toBe(item.sessionId);
        expect(item.project).toBe(item.sessionId === "two" ? undefined : "Project");
        const found = f.requests.locate(item);
        expect(found.ok).toBe(true);
        expect(JSON.stringify(found)).not.toContain(sample);
      }
    }
    f.records.get("one")!.title = "修复搜索结果（第 2 次）";
    f.records.get("one")!.workspaceRoot = "D:/work/移动端 - UI";
    expect(f.requests.list().items[0]).toMatchObject({ title: "修复搜索结果（第 2 次）", project: "移动端 - UI" });
  } finally { f.answerAll(); await Promise.all([pending, background]); }
});

it("提问同号替换后返回未接受，仍在等待的主动跳过返回成功", async () => {
  const f = setup();
  const pending = f.question()(questions);
  await flush();
  const first = [...f.pendingQuestions.values()][0]!;
  f.records.get("one")!.createdAt++;
  expect(first.finish({ answers: questions.map(item => ({ question: item.question, answers: ["private choice"] })) })).toBe(false);
  expect(await pending).toEqual({ status: "skipped" });
  expect(f.requests.list().items).toHaveLength(0);
  const next = f.question()(questions);
  await flush();
  expect([...f.pendingQuestions.values()][0]!.finish(null)).toBe(true);
  expect(await next).toEqual({ status: "skipped" });
});

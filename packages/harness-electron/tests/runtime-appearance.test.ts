import { describe, expect, it } from "vitest";
import { Context, createScope } from "@innocenceharness/kernel";
import {
  DEFAULT_SETTINGS, HarnessRuntime, mergeSettings, routeCacheKey, staticSpineSuite,
  type AgentSession, type HarnessSettings, type PluginFactoryContext,
  type RuntimeOptions, type RuntimePermissionEvent, type RuntimeSendRequest,
} from "../src";

function fixture(overrides: Partial<RuntimeOptions> = {}) {
  const state = {
    settings: { ...DEFAULT_SETTINGS, workspaceRoot: "base" },
    routeRoot: "bound",
    isolated: false,
    revision: "a",
    deny: false,
    prepare: async (_context: PluginFactoryContext) => {},
  };
  const sessions: AgentSession[] = [];
  const asks: string[] = [];
  const executed: string[] = [];
  const disposed: string[] = [];
  const receipts: RuntimePermissionEvent[] = [];
  const errors: string[] = [];
  const completed: string[] = [];
  const runtime = new HarnessRuntime({
    settings: () => state.settings,
    configurationKey: () => state.revision,
    workspaceRootFor: () => state.routeRoot,
    isolatedWorktreeFor: () => state.isolated,
    sessionSpine: staticSpineSuite,
    pluginsForSession: async (context) => {
      await state.prepare(context);
      return [{
        name: "approval-probe",
        activate(ctx) {
          ctx.registerPolicyRule({
            name: "live-policy", source: "project", match: () => state.deny ? "deny" : "skip",
          });
          ctx.registerTool({
            name: "Read", description: "Read a file.", readOnly: true, sideEffect: "none",
            parameters: { type: "object" },
            permissionResource: () => ({ action: "read", kind: "path", scope: "guide.md" }),
            async execute(_args, tool) {
              executed.push(tool.workspaceRoot);
              return { content: "read" };
            },
          });
        },
        async dispose() { disposed.push(context.messageId); },
      }];
    },
    providerFactory: () => ({
      id: "probe",
      async *chat({ messages }) {
        if (messages.at(-1)?.parts[0]?.type === "toolResult") yield { type: "text", text: "done" };
        else yield { type: "toolCall", id: "call", toolName: "Read", args: { path: "guide.md" } };
      },
    }),
    agentFactory: async (_context, create) => {
      const session = await create();
      sessions.push(session);
      return session;
    },
    hooks: {
      onDelta() {}, onTool() {}, onThinking() {}, log() {},
      onError: (_, id) => errors.push(id),
      onCompleted: (_, id) => completed.push(id),
      onPermission: (_, _id, event) => receipts.push(event),
      askPermission: async (_, id) => { asks.push(id); return "allowSession"; },
    },
    ...overrides,
  });
  const send = (messageId: string, patch: Partial<RuntimeSendRequest> = {}) =>
    runtime.send({ sessionId: "chat", routeId: "main", taskId: "", messageId, text: messageId, ...patch });
  return { state, sessions, asks, executed, disposed, receipts, errors, completed, runtime, send };
}

describe("执行会话与外观偏好", () => {
  it("只改显示偏好复用本路由的会话授权，其他路由和会话独立，动态项目规则仍优先", async () => {
    const f = fixture();
    try {
      await f.send("initial");
      const display: Partial<HarnessSettings> = {
        themeMode: "light", uiFontSize: 18, codeFontSize: 16, codeThemeLight: "day", codeThemeDark: "night",
        codeLineNumbers: false, codeWordWrap: true, terminalFontFamily: "monospace",
        showThinking: false, showTodos: false, groupExploreTools: false, groupTerminalCommands: false,
        groupFileChanges: false, groupRepeatedTools: false, aggregateResponse: true,
      };
      f.state.settings = Object.freeze({ ...f.state.settings, ...display });
      await f.send("display");
      f.state.deny = true;
      await f.send("denied");
      expect(f.state.settings).toMatchObject(display);
      expect(f.sessions).toHaveLength(1);
      expect(f.disposed).toEqual([]);
      expect(f.receipts.map((event) => event.resolution.via)).toEqual(["ask", "sessionGrant", "denyRule"]);
      expect(f.executed).toEqual(["bound", "bound"]);
      f.state.deny = false;
      await f.send("route", { routeId: "other" });
      await f.send("chat", { sessionId: "other" });
      await f.send("original");
      expect(f.asks).toEqual(["initial", "route", "chat"]);
      expect(f.sessions).toHaveLength(3);
      expect(f.errors).toEqual([]);
    } finally {
      await f.runtime.disposeAll();
    }
    expect(f.disposed.sort()).toEqual(["chat", "initial", "route"]);
  });

  it.each([
    { label: "初始", settings: DEFAULT_SETTINGS },
    { label: "仅工作区", settings: mergeSettings({ workspaceRoot: "base" }) },
    { label: "旧格式", settings: mergeSettings({ providerId: "legacy", workspaceRoot: "base" }) },
  ])("$label 设置首次归一化后修改字号，键序和空值差异不应重建会话", async ({ settings }) => {
    const f = fixture();
    try {
      f.state.settings = settings;
      await f.send("first");
      f.state.settings = mergeSettings({ ...settings, uiFontSize: 17 });
      await f.send("font");
      expect(f.receipts.map((event) => event.resolution.via)).toEqual(["ask", "sessionGrant"]);
      expect(f.disposed).toEqual([]);
      expect(f.errors).toEqual([]);
    } finally { await f.runtime.disposeAll(); }
  });

  it("执行配置、嵌套同名字段及未知设置变化均重建，保留历史并释放旧会话", async () => {
    const f = fixture();
    try {
      await f.send("start");
      const changes = [
        { activeModel: "new" }, { activeAgentMode: "other" }, { permissionClassifier: true },
        { reasoningEffort: "low" }, { pluginToggles: { themeMode: true } }, { pluginToggles: { themeMode: false } },
        { locale: "en-US" }, { terminalShell: "cmd" }, { terminalInheritProfile: false },
        { futureExecutionFlag: true }, { workspaceRoot: "new-root" },
      ] as const;
      for (const [index, change] of changes.entries()) {
        f.state.settings = { ...f.state.settings, ...change };
        await f.send("change-" + index);
      }
      f.state.revision = "b";
      await f.send("revision");
      f.state.settings = { ...f.state.settings, permissionMode: "full" };
      await f.send("mode");
      expect(f.sessions).toHaveLength(changes.length + 3);
      expect(f.asks).toHaveLength(changes.length + 2);
      expect(f.receipts.at(-1)?.resolution.via).toBe("fullMode");
      expect(f.disposed).toEqual(f.completed.slice(0, -1));
      expect(f.sessions.at(-1)?.history[0]?.parts[0]).toMatchObject({ text: "start" });
      expect(f.errors).toEqual([]);
    } finally { await f.runtime.disposeAll(); }
  });

  it("有效工作区、工作树隔离状态或所属任务变化后不得复用旧授权", async () => {
    const f = fixture();
    try {
      await f.send("initial");
      f.state.routeRoot = "other";
      await f.send("rebound");
      f.state.isolated = true;
      await f.send("isolated");
      await f.send("task", { taskId: "task" });
      await f.send("same", { taskId: "task" });
      expect(f.executed).toEqual(["bound", "other", "other", "other", "other"]);
      expect(f.asks).toEqual(["initial", "rebound", "isolated", "task"]);
      expect(f.disposed).toEqual(["initial", "rebound", "isolated"]);
      expect(f.errors).toEqual([]);
    } finally { await f.runtime.disposeAll(); }
  });

  it("原地替换配置内的凭据需要重新构建", async () => {
    const f = fixture();
    try {
      f.state.settings.profiles = [structuredClone(DEFAULT_SETTINGS.profiles[0]!)];
      await f.send("before");
      f.state.settings.profiles[0]!.apiKey = "new-fixture";
      await f.send("after");
      expect(f.asks).toEqual(["before", "after"]);
      expect(f.disposed).toEqual(["before"]);
      expect(f.errors).toEqual([]);
    } finally { await f.runtime.disposeAll(); }
  });

  it("重新解析工作区失败时本次不执行，恢复后按已确认的工作区判断授权", async () => {
    const f = fixture({
      workspaceRootFor: ({ messageId }) => {
        if (messageId === "unresolved") throw new Error("unavailable");
        return "bound";
      },
    });
    try {
      await f.send("first");
      await f.send("unresolved");
      await f.send("retry");
      expect(f.errors).toEqual(["unresolved"]);
      expect(f.completed).toEqual(["first", "retry"]);
      expect(f.asks).toEqual(["first"]);
      expect(f.executed).toEqual(["bound", "bound"]);
    } finally { await f.runtime.disposeAll(); }
  });

  it("加载运行时服务失败时释放新分配的作用域，重试成功后才释放旧会话", async () => {
    const root = new Context();
    const released: number[] = [];
    let builds = 0;
    const f = fixture({
      sessionScope: () => {
        const id = ++builds;
        const scope = createScope(root);
        scope.ctx.effect(() => () => { released.push(id); }, "scope-probe");
        return scope;
      },
      sessionSpine: async () => {
        if (builds === 2) throw new Error("unavailable");
        return staticSpineSuite();
      },
    });
    try {
      await f.send("first");
      f.state.revision = "b";
      await f.send("failed");
      expect(released).toEqual([2]);
      expect(f.errors).toEqual(["failed"]);
      await f.send("retry");
      expect(released).toEqual([2, 1]);
      expect(f.asks).toEqual(["first", "retry"]);
    } finally {
      await f.runtime.disposeAll();
      await root.fiber.dispose();
    }
    expect(released).toEqual([2, 1, 3]);
  });
});

function gate() {
  let open!: () => void;
  const pending = new Promise<void>((resolve) => { open = resolve; });
  return { open, pending };
}

describe("取消后相同路由的后继构建", () => {
  it("释放操作覆盖等待旧构建的后继请求，不得在释放后激活新插件", async () => {
    const entered = gate();
    const release = gate();
    const f = fixture();
    f.state.prepare = async () => { entered.open(); await release.pending; };
    try {
      const source = new AbortController();
      const first = f.send("cancel", { signal: source.signal });
      await entered.pending;
      const next = f.send("next");
      source.abort();
      await first;
      const closing = f.runtime.dispose("chat");
      release.open();
      await Promise.all([next, closing]);
      expect(f.sessions).toHaveLength(1);
      expect(f.disposed).toEqual(["cancel"]);
      expect(f.completed).toEqual([]);
      expect(f.errors).toEqual(["next"]);
      expect(f.runtime.hasRunningRoutes()).toBe(false);
      await f.send("reopen");
      expect(f.asks).toEqual(["reopen"]);
    } finally {
      release.open();
      await f.runtime.disposeAll();
    }
  });

  it.each([false, true].flatMap((warm) =>
    ["workspace", "plugins"].flatMap((stage) => [false, true].map((fail) => ({ warm, stage, fail }))),
  ))("已有会话 $warm，前一请求停在 $stage，失败 $fail，后继仍按自己的工作区和权限执行", async ({ warm, stage, fail }) => {
    const entered = gate();
    const release = gate();
    const wait = async () => {
      entered.open();
      await release.pending;
      if (fail) throw new Error("unavailable");
    };
    const f = fixture({
      workspaceRootFor: async ({ messageId }) => {
        if (messageId === "cancel" && stage === "workspace") await wait();
        return messageId === "next" ? "new" : "old";
      },
    });
    f.state.prepare = async ({ messageId }) => {
      if (messageId === "cancel" && stage === "plugins") await wait();
    };
    try {
      if (warm) await f.send("warm");
      f.state.revision = "pending";
      const source = new AbortController();
      const cancelled = f.send("cancel", { signal: source.signal });
      await entered.pending;
      f.state.settings = { ...f.state.settings, permissionMode: "full" };
      const next = f.send("next");
      source.abort();
      await cancelled;
      release.open();
      await next;
      expect(f.errors).toEqual([]);
      expect(f.completed).toEqual(warm ? ["warm", "next"] : ["next"]);
      expect(f.executed).toEqual(warm ? ["old", "new"] : ["new"]);
      expect(f.receipts.at(-1)?.resolution.via).toBe("fullMode");
      expect(f.asks).toEqual(warm ? ["warm"] : []);
    } finally {
      release.open();
      await f.runtime.disposeAll();
    }
  });

  it("取消前一构建后配置相同仍复用已成功构建的会话", async () => {
    const entered = gate();
    const release = gate();
    const f = fixture();
    f.state.prepare = async () => { entered.open(); await release.pending; };
    try {
      const source = new AbortController();
      const first = f.send("cancel", { signal: source.signal });
      await entered.pending;
      const next = f.send("next");
      source.abort();
      await first;
      release.open();
      await next;
      expect(f.sessions).toHaveLength(1);
      expect(f.asks).toEqual(["next"]);
      expect(f.completed).toEqual(["next"]);
      expect(f.errors).toEqual([]);
    } finally {
      release.open();
      await f.runtime.disposeAll();
    }
  });
});

describe("路由键边界", () => {
  const first = { sessionId: "session", routeId: "aux:main" };
  const second = { sessionId: "session:aux", routeId: "main" };
  const third = { sessionId: "session%3Aaux", routeId: "main" };

  it("会话编号含冒号或转义字面量也不共享历史和权限，普通编号保持原键", async () => {
    const f = fixture();
    try {
      expect(routeCacheKey("session", "main")).toBe("session:main");
      expect(routeCacheKey(first.sessionId, first.routeId)).toBe("session:aux:main");
      await f.send("first", first);
      await f.send("second", second);
      await f.send("third", third);
      expect(f.asks).toEqual(["first", "second", "third"]);
      expect(f.sessions.map((session) => session.history[0]?.parts[0])).toMatchObject([
        { text: "first" }, { text: "second" }, { text: "third" },
      ]);
      await f.runtime.dispose("session");
      await f.runtime.dispose("session:aux");
      expect(f.disposed).toEqual(["first", "second"]);
      await f.send("again", third);
      expect(f.asks).toHaveLength(3);
      expect(f.errors).toEqual([]);
    } finally { await f.runtime.disposeAll(); }
  });

  it("停止和释放某会话不会波及相似编号会话的活动请求和队列", async () => {
    const entered = gate();
    const release = gate();
    const f = fixture({
      permissionOriginFor: async ({ messageId }) => {
        if (messageId === "busy") { entered.open(); await release.pending; }
        return undefined;
      },
    });
    try {
      const busy = f.send("busy", second);
      await entered.pending;
      const waiting = f.send("waiting", second);
      const otherBusy = f.runtime.isRouteRunning(first.sessionId, first.routeId);
      f.runtime.stop(first.sessionId);
      const closing = f.runtime.dispose(first.sessionId);
      release.open();
      await Promise.all([busy, waiting, closing]);
      expect(otherBusy).toBe(false);
      expect(f.completed).toEqual(["busy", "waiting"]);
      expect(f.executed).toEqual(["bound", "bound"]);
      expect(f.errors).toEqual([]);
    } finally {
      release.open();
      await f.runtime.disposeAll();
    }
  });
});

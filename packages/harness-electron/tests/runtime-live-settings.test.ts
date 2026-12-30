import { getEventListeners } from "node:events";
import { describe, expect, it, vi } from "vitest";
import type { PermissionClassifier } from "@innocenceharness/harness-permissions";
import type { Provider } from "@innocenceharness/harness-providers";
import { RouteSessionCache } from "../src/route-cache";
import {
  DEFAULT_SETTINGS, HarnessRuntime, staticSpineSuite, type AgentSession, type HarnessSettings,
  type PermissionAsk, type ProviderProfile, type RuntimeOptions, type RuntimeSendRequest,
} from "../src";

function gate() {
  let open!: () => void;
  const pending = new Promise<void>((resolve) => { open = resolve; });
  return { open, pending };
}

const profile = (id: string): ProviderProfile => ({
  id, name: id, kind: DEFAULT_SETTINGS.profiles[0]!.kind, enabled: true, apiKey: "first-value", baseURL: "local",
  models: ["one", "two"].map((model) => ({
    id: model, source: "manual", contextWindow: 60_000, maxInput: 45_000, maxOutput: 4_096,
  })),
});

function fixture(options: Partial<RuntimeOptions> = {}) {
  let settings: HarnessSettings = {
    ...DEFAULT_SETTINGS, workspaceRoot: "fixture", profiles: [profile("active"), profile("other")],
    activeProfileId: "active", activeModel: "one", permissionClassifier: false, permissionMode: "ask",
  };
  const sessions: AgentSession[] = [];
  const disposed: string[] = [];
  const errors: string[] = [];
  const calls: string[] = [];
  const requests: PermissionAsk[] = [];
  const requestMessages: string[] = [];
  const completed: string[] = [];
  const log = vi.fn();
  const classify = vi.fn((snapshot: HarnessSettings): PermissionClassifier | undefined => {
    if (!snapshot.permissionClassifier) return;
    return { classify: async () => ({ decision: "allow", reason: snapshot.activeModel }) };
  });
  const asks = vi.fn(async (_ask: PermissionAsk) => "allow" as "allow" | "allowSession");
  const step = vi.fn(async () => {
    const { activeProfileId, activeModel } = settings;
    const identity = activeProfileId + "/" + activeModel;
    const provider: Provider = {
      id: activeProfileId,
      async *chat() {
        calls.push(identity);
        yield { type: "text", text: identity };
      },
    };
    return { provider };
  });
  const provider: Provider = {
    id: "boundary", resolveStep: step,
    async *chat() { yield { type: "text", text: "unexpected static fallback" }; },
  };
  const runtime = new HarnessRuntime({
    liveSettings: true, settings: () => settings, sessionSpine: staticSpineSuite,
    pluginsForSession: ({ messageId }) => [{
      name: "probe", activate(ctx) { ctx.registerProvider(provider); },
      dispose() { disposed.push(messageId); },
    }],
    agentFactory: async (_context, create) => {
      const session = await create();
      sessions.push(session);
      return session;
    },
    permissionClassifierFor: classify,
    hooks: {
      onDelta() {}, onTool() {}, onThinking() {}, log,
      onCompleted: (_, id) => completed.push(id),
      onError: (_, _id, message) => errors.push(message),
      askPermission: async (_, id, ask) => { requestMessages.push(id); requests.push(ask); return asks(ask); },
    },
    ...options,
  });
  const update = (change: Partial<HarnessSettings>, notify = true) => {
    const previous = settings;
    settings = { ...previous, ...change };
    if (notify) runtime.refreshSettings(previous);
  };
  const send = (messageId: string, patch: Partial<RuntimeSendRequest> = {}) =>
    runtime.send({ sessionId: "chat", routeId: "main", taskId: "", messageId, text: messageId, ...patch });
  return { runtime, send, update, sessions, disposed, calls, errors, requests, requestMessages, completed, classify, asks, log, step, get settings() { return settings; } };
}

function permission(session: AgentSession, signal?: AbortSignal) {
  return session.permission.resolve({
    toolName: "Write", resource: { action: "write", kind: "path", scope: "sample" }, args: { path: "sample" },
  }, { readOnly: false }, signal);
}

describe("活动路由的实时设置", () => {
  it("传入的中止信号不被先注册的监听器截断，已完成的调用解除转发", async () => {
    const f = fixture();
    const release = gate();
    const entered = gate();
    try {
      await f.send("first");
      const session = f.sessions[0]!;
      const controller = new AbortController();
      const { signal } = controller;
      controller.signal.addEventListener("abort", (event) => event.stopImmediatePropagation(), { once: true });
      await session.run("done", signal);
      const count = getEventListeners(signal, "abort").length;
      let stopped = false;
      f.step.mockImplementationOnce(async () => {
        entered.open();
        await release.pending;
        return { provider: { id: "unused", async *chat() { yield { type: "text", text: "Wrong" }; } } };
      });
      const request = session.run("waiting", signal).then((result) => { stopped = result.aborted; });
      await entered.pending;
      controller.abort();
      await new Promise<void>((resolve) => setImmediate(resolve));
      const stoppedBeforeDelivery = stopped;
      release.open();
      await request;
      expect(stoppedBeforeDelivery).toBe(true);
      expect(count).toBe(1);
      expect(getEventListeners(signal, "abort")).toHaveLength(0);
    } finally {
      release.open();
      await f.runtime.disposeAll();
    }
  });

  it.each([true, false])("解析入口异常脱敏，首次探测失败 %s，更新和释放不重读入口", async (brokenAtMount) => {
    let broken = brokenAtMount;
    const provider: Provider = {
      id: "fixture",
      get resolveStep() {
        if (broken) throw new Error("private-provider-detail");
        return async () => ({
          provider: { id: "current", async *chat() { yield { type: "text" as const, text: "Done" }; } },
        });
      },
      async *chat() { throw new Error("Unexpected provider"); },
    };
    const f = fixture({ pluginsForSession: () => [], providerFactory: () => provider });
    try {
      if (brokenAtMount) {
        await f.send("failed");
        expect(f.errors).toHaveLength(1);
        expect(JSON.stringify([f.errors, f.log.mock.calls])).not.toContain("private-provider-detail");
      }
      broken = false;
      await f.send("working");
      expect(f.completed).toEqual(["working"]);
      broken = true;
      expect(() => f.update({ permissionMode: "plan" })).not.toThrow();
      expect(f.sessions[0].permission.getMode()).toBe("plan");
      await expect(f.runtime.disposeAll()).resolves.toBeUndefined();
    } finally {
      broken = false;
      await f.runtime.disposeAll();
    }
  });

  it("同一会话复用多轮后重建，退出询问仍归上一次实际运行的消息和来源", async () => {
    const f = fixture();
    try {
      await f.send("original");
      const old = f.sessions[0];
      const origin = { kind: "background" as const, routeId: "main" };
      await f.send("previous", { origin });
      expect(f.sessions).toHaveLength(1);
      const dispose = old.dispose.bind(old);
      vi.spyOn(old, "dispose").mockImplementationOnce(async () => {
        await permission(old);
        await dispose();
      });
      f.update({ workspaceRoot: "other" });
      await f.send("replacement", { taskId: "new-task", origin: { kind: "teammate", taskId: "new-task" } });
      expect(f.asks).toHaveBeenCalledOnce();
      expect(f.requests[0]).toMatchObject({ origin, workspaceRoot: "fixture" });
      expect(f.requestMessages).toEqual(["previous"]);
    } finally {
      await f.runtime.disposeAll();
    }
  });

  it("上一轮的异步询问在同一路由下一轮才到达，保留原消息和原发起者", async () => {
    const f = fixture();
    const release = gate();
    let decision: Promise<unknown> | undefined;
    f.step.mockImplementationOnce(async () => {
      decision = release.pending.then(() => permission(f.sessions[0]));
      return { provider: { id: "active", async *chat() { yield { type: "text" as const, text: "Done" }; } } };
    });
    try {
      await f.send("original", { origin: { kind: "background" } });
      await f.send("next");
      release.open();
      await decision;
      expect(f.requestMessages).toEqual(["original"]);
      expect(f.requests[0].origin?.kind).toBe("background");
    } finally {
      release.open();
      await f.runtime.disposeAll();
    }
  });

  it("同一路由切换服务、模型、思考和权限保留作用域，子代理取当前步骤且不带首个窗口", async () => {
    const suite = staticSpineSuite();
    const createSessionPlugin = vi.fn(suite.session.createSessionPlugin);
    const commit = vi.spyOn(RouteSessionCache.prototype, "commit");
    const f = fixture({ sessionSpine: () => ({ ...suite, session: { ...suite.session, createSessionPlugin } }) });
    try {
      await f.send("first");
      const parent = f.sessions[0]!;
      f.update({ profiles: structuredClone(f.settings.profiles), activeProfileId: "other", activeModel: "two" });
      f.update({ reasoningEffort: "high", permissionMode: "full" });
      await f.send("second");
      const child = await parent.spawner.run({ systemPrompt: "Summarize.", prompt: "Check.", tools: "all" });
      expect(child.finalText).toBe("other/two");
      expect(f.calls).toEqual(["active/one", "other/two", "other/two"]);
      expect(f.sessions).toHaveLength(1);
      expect(parent.permission.getMode()).toBe("full");
      expect(parent.history).toHaveLength(4);
      expect(parent.options.compaction).toBeUndefined();
      expect(commit).toHaveBeenCalledOnce();
      expect(commit.mock.calls[0]![1]).not.toContain("first-value");
      expect(createSessionPlugin).toHaveBeenCalledTimes(2);
      for (const [options] of createSessionPlugin.mock.calls) {
        expect(options.compaction).toBeUndefined();
        expect(options.provider).toBe(parent.provider);
      }
      expect(f.disposed).toHaveLength(0);
      expect(f.errors).toHaveLength(0);
    } finally {
      commit.mockRestore();
      await f.runtime.disposeAll();
    }
    expect(f.disposed).toEqual(["first"]);
  });

  it("所有任务、会话和路由同步换档，只有真实切换才复位已批准计划", async () => {
    const f = fixture();
    try {
      f.update({ permissionMode: "plan" }, false);
      await f.send("main");
      await f.send("branch", { taskId: "task", routeId: "branch" });
      await f.send("other", { sessionId: "other" });
      expect(f.sessions).toHaveLength(3);
      const controls = f.sessions.map((session) => {
        session.permission.approvePlan();
        return vi.spyOn(session, "setPermissionMode");
      });
      f.update({ activeModel: "two", themeMode: "dark" });
      f.update({ permissionClassifier: true });
      await f.send("again");
      for (const session of f.sessions) expect(await permission(session)).toMatchObject({ via: "classifier", reason: "two" });
      for (const control of controls) expect(control).not.toHaveBeenCalled();
      f.update({ permissionMode: "auto" });
      f.update({ permissionMode: "plan" });
      for (const session of f.sessions) expect(await permission(session)).toMatchObject({ via: "planMode", decision: "deny" });
      for (const control of controls) expect(control.mock.calls).toEqual([["auto"], ["plan"]]);
      f.update({ permissionMode: "full" }, false);
      await f.send("reuse");
      expect(f.sessions).toHaveLength(3);
      expect(f.sessions[0]!.permission.getMode()).toBe("full");
      expect(f.errors).toEqual([]);
    } finally { await f.runtime.disposeAll(); }
  });

  it("关闭预检和无关设置不打断当前询问，换档立即撤销授权而不取消回合", async () => {
    const f = fixture();
    const wait = gate();
    const started = gate();
    const run = new AbortController();
    try {
      await f.send("first");
      f.asks.mockImplementationOnce(async () => { started.open(); await wait.pending; return "allowSession"; });
      const session = f.sessions[0]!;
      const pending = permission(session, run.signal);
      await started.pending;
      const ask = f.requests[0]!;
      f.update({ activeModel: "two", reasoningEffort: "low" });
      f.update({ locale: "zh-CN" });
      expect(ask.signal).not.toBe(run.signal);
      expect(ask.signal?.aborted).toBe(false);
      f.update({ permissionMode: "full" });
      expect(ask.signal?.aborted).toBe(true);
      expect(run.signal.aborted).toBe(false);
      wait.open();
      expect((await pending).decision).toBe("deny");
      f.update({ permissionMode: "ask" });
      expect((await permission(session)).via).toBe("ask");
      expect(f.asks).toHaveBeenCalledTimes(2);
    } finally { wait.open(); await f.runtime.disposeAll(); }
  });

  it("预检绑定当前模型与凭据，其余服务、模型、显示项变化不替换，工厂故障安全回到人工", async () => {
    const f = fixture();
    try {
      f.update({ permissionClassifier: true }, false);
      await f.send("first");
      const session = f.sessions[0]!;
      const revision = session.permission.getRevision();
      const profiles = structuredClone(f.settings.profiles);
      profiles[1]!.apiKey = "other-value";
      profiles[0]!.models[1]!.maxOutput = 77;
      f.update({ profiles, themeMode: "light" });
      expect(session.permission.getRevision()).toBe(revision);
      expect(f.classify).toHaveBeenCalledOnce();
      f.update({ activeModel: "two" });
      expect(await permission(session)).toMatchObject({ via: "classifier", reason: "two" });
      const changed = structuredClone(profiles);
      changed[0]!.models[1]!.maxOutput = 99;
      f.update({ profiles: changed });
      f.update({ reasoningEffort: "high" });
      const rotated = structuredClone(changed);
      rotated[0]!.apiKey = "private-value";
      f.update({ profiles: rotated });
      expect(f.classify).toHaveBeenCalledTimes(5);
      f.classify.mockImplementationOnce(() => { throw new Error("private-value"); });
      f.update({ activeModel: "one" });
      expect((await permission(session)).via).toBe("ask");
      expect(JSON.stringify(f.log.mock.calls)).not.toContain("private-value");
      f.update({ permissionClassifier: false });
      f.update({ permissionClassifier: true });
      expect((await permission(session)).via).toBe("classifier");
      f.update({ permissionClassifier: false });
      expect((await permission(session)).via).toBe("ask");
      await f.send("second");
      expect(f.sessions).toHaveLength(1);
      expect(f.errors).toEqual([]);
    } finally { await f.runtime.disposeAll(); }
  });

  it("在途创建被取消后可复用，落地和排队发送以最新档位与预检为准", async () => {
    const started = gate();
    const ready = gate();
    const f = fixture({
      agentFactory: async (_context, create) => {
        const session = await create();
        f.sessions.push(session);
        started.open();
        await ready.pending;
        return session;
      },
    });
    try {
      const controller = new AbortController();
      const first = f.send("first", { signal: controller.signal });
      await started.pending;
      const next = f.send("queued");
      controller.abort();
      await first;
      f.update({ activeModel: "two", permissionMode: "plan", permissionClassifier: true });
      ready.open();
      await next;
      expect(f.sessions).toHaveLength(1);
      expect(f.completed).toEqual(["queued"]);
      expect(f.calls).toEqual(["active/two"]);
      const session = f.sessions[0]!;
      expect(session.permission.getMode()).toBe("plan");
      session.permission.approvePlan();
      expect(await permission(session)).toMatchObject({ via: "classifier", reason: "two" });
      expect(f.errors).toEqual([]);
    } finally { ready.open(); await f.runtime.disposeAll(); }
  });

  it("项目、隔离、任务归属、能力目录、插件、模式和未知顶层设置仍重建并保留历史", async () => {
    let root = "home";
    let isolated = false;
    let revision = "start";
    const f = fixture({ workspaceRootFor: () => root, isolatedWorktreeFor: () => isolated, configurationKey: () => revision });
    try {
      await f.send("start");
      root = "moved";
      await f.send("new-root");
      isolated = true;
      await f.send("isolated");
      const task = { taskId: "task" };
      await f.send("task", task);
      revision = "next";
      await f.send("registry", task);
      f.update({ pluginToggles: { activeModel: true } });
      await f.send("plugin", task);
      f.update({ activeAgentMode: "special" });
      await f.send("mode", task);
      f.update({ computerEnabled: false });
      await f.send("computer", task);
      f.update({ terminalShell: "cmd" });
      await f.send("shell", task);
      f.update({ enhancedFindGrep: false });
      await f.send("search", task);
      f.update({ languageServers: [{ id: "local", command: "local", extensions: [".probe"] }] });
      await f.send("language", task);
      f.update({ externalSkillDiscovery: false });
      await f.send("skills", task);
      f.update({ futureSetting: true } as Partial<HarnessSettings>);
      await f.send("extra", task);
      expect(f.sessions).toHaveLength(13);
      expect(f.disposed).toEqual(f.completed.slice(0, -1));
      expect(f.sessions.at(-1)!.history[0]?.parts[0]).toMatchObject({ text: "start" });
      expect(f.errors).toEqual([]);
    } finally { await f.runtime.disposeAll(); }
  });

  it("主机现读、界面及重启生效的首选项不改变已绑定工作区的作用域与授权", async () => {
    const f = fixture({ workspaceRootFor: () => "bound" });
    try {
      await f.send("first");
      f.asks.mockResolvedValueOnce("allowSession");
      await permission(f.sessions[0]!);
      f.update({
        workspaceRoot: "other", locale: "en-US", externalEditorCommand: "open", externalEditorId: "external",
        terminalInheritProfile: false, showComputerButton: false, browserEnabled: false,
        browserIgnoreCertificateErrors: true, httpProxy: "local", proxyBypass: "private", customCaCert: "fixture",
        hardwareAcceleration: false, previewUpdates: true, autoDownloadUpdates: false, taskNotifications: true,
        notificationSound: false, closeToTray: true, keepAwake: true, interactionMode: "steer", questionAutoContinue: true,
        autoArchiveTasks: true, archiveRetentionDays: 7, onboarded: true, telemetryOptIn: true,
      });
      await f.send("second");
      expect(f.sessions).toHaveLength(1);
      expect((await permission(f.sessions[0]!)).via).toBe("sessionGrant");
      expect(f.errors).toEqual([]);
    } finally { await f.runtime.disposeAll(); }
  });

  it.each([false, true])("旧提供方即使宿主开关为 %s 也保留模式与模型重建语义", async (liveSettings) => {
    const f = fixture({
      liveSettings, pluginsForSession: () => [],
      providerFactory: () => ({ id: "old", async *chat() { yield { type: "text", text: "answer" }; } }),
    });
    try {
      await f.send("first");
      f.update({ activeModel: "two", permissionMode: "full" });
      expect(f.sessions[0]?.permission.getMode()).toBe("ask");
      await f.send("second");
      expect(f.sessions).toHaveLength(2);
      expect(f.sessions[1]?.options.compaction).toEqual({ contextWindow: 60_000, maxInput: 45_000, maxOutput: 4_096 });
      expect(f.sessions[1]?.permission.getMode()).toBe("full");
      expect(f.errors).toEqual([]);
    } finally { await f.runtime.disposeAll(); }
  });

  it("相同服务或模型编号重复后立即撤下分类器，恢复为单一选择后重新安装", async () => {
    const f = fixture();
    try {
      f.update({ permissionClassifier: true }, false);
      await f.send("first");
      const session = f.sessions[0]!;
      const current = f.settings.profiles[0]!;
      expect((await permission(session)).via).toBe("classifier");
      f.update({ profiles: [current, { ...current, enabled: false }] });
      expect((await permission(session)).via).toBe("ask");
      f.update({ profiles: [current] });
      expect((await permission(session)).via).toBe("classifier");
      f.update({ profiles: [{ ...current, models: [...current.models, current.models[0]!] }] });
      expect((await permission(session)).via).toBe("ask");
    } finally { await f.runtime.disposeAll(); }
  });

  it("模型步正在发送时更新配置，排队的下一轮使用新快照而不重建", async () => {
    const f = fixture();
    const sent = gate();
    const release = gate();
    f.step.mockResolvedValueOnce({ provider: {
      id: "old",
      async *chat() {
        sent.open();
        await release.pending;
        yield { type: "text", text: "old response" };
      },
    } });
    try {
      const first = f.send("first");
      await sent.pending;
      const next = f.send("queued");
      f.update({ activeProfileId: "other", activeModel: "two", permissionMode: "full" });
      release.open();
      await Promise.all([first, next]);
      expect(f.completed).toEqual(["first", "queued"]);
      expect(f.sessions).toHaveLength(1);
      expect(f.calls).toEqual(["other/two"]);
      const history = f.sessions[0]!.history;
      expect(history[1]?.parts[0]).toMatchObject({ text: "old response" });
      expect(history[3]?.parts[0]).toMatchObject({ text: "other/two" });
      expect(f.errors).toEqual([]);
    } finally { release.open(); await f.runtime.disposeAll(); }
  });

  it("子代理工具等待期间换档，旧批准失效，下一个子代理即时使用新权限", async () => {
    const executed = vi.fn();
    const f = fixture({
      providerFactory: () => ({
        id: "child-probe",
        async *chat() { throw new Error("Unexpected fallback"); },
        async resolveStep() {
          return { provider: {
            id: "probe",
            async *chat({ messages }) {
              const input = messages.at(-1)?.parts[0];
              if (input?.type === "text" && input.text === "child") {
                yield { type: "toolCall", id: "request", toolName: "Read", args: { path: "guide" } };
              } else yield { type: "text", text: "done" };
            },
          } };
        },
      }),
      pluginsForSession: () => [{
        name: "read-test",
        activate(ctx) {
          ctx.registerTool({
            name: "Read", description: "Read a sample.", readOnly: true, sideEffect: "none",
            parameters: { type: "object" },
            permissionResource: () => ({ action: "read", kind: "path", scope: "guide" }),
            async execute() { executed(); return { content: "sample" }; },
          });
        },
      }],
    });
    const asking = gate();
    const release = gate();
    f.asks.mockImplementationOnce(async () => { asking.open(); await release.pending; return "allowSession"; });
    try {
      await f.send("main");
      const run = () => f.sessions[0]!.spawner.run({ systemPrompt: "Read.", prompt: "child", tools: "all" });
      const first = run();
      await asking.pending;
      f.update({ permissionMode: "full" });
      expect(f.requests[0]?.signal?.aborted).toBe(true);
      release.open();
      await first;
      expect(executed).not.toHaveBeenCalled();
      await run();
      expect(executed).toHaveBeenCalledOnce();
      expect(f.asks).toHaveBeenCalledOnce();
      expect(f.errors).toEqual([]);
    } finally { release.open(); await f.runtime.disposeAll(); }
  });

  it.each(["replace", "delete", "all"])("旧路由等待退出审批时换档，撤销旧询问且不再签发 %s", async (kind) => {
    const f = fixture();
    const started = gate();
    const answer = gate();
    const results: string[] = [];
    let closing: Promise<unknown> | undefined;
    try {
      await f.send("original");
      const previous = f.sessions[0];
      const dispose = previous.dispose.bind(previous);
      f.asks.mockImplementationOnce(async () => { started.open(); await answer.pending; return "allow"; });
      vi.spyOn(previous, "dispose").mockImplementationOnce(async () => {
        results.push((await permission(previous)).decision);
        results.push((await permission(previous)).decision);
        await dispose();
      });
      if (kind === "replace") {
        f.update({ workspaceRoot: "new" });
        closing = f.send("replacement");
      } else {
        closing = kind === "delete" ? f.runtime.dispose("chat") : f.runtime.disposeAll();
      }
      await started.pending;
      f.update({ themeMode: "dark" });
      expect(f.requests[0].signal?.aborted).toBe(false);
      f.update({ permissionMode: "plan" });
      expect(f.requests[0].signal?.aborted).toBe(true);
      answer.open();
      await closing;
      expect(results).toEqual(["deny", "deny"]);
      expect(f.asks).toHaveBeenCalledOnce();
      if (kind === "replace") expect(f.sessions.at(-1)!.permission.getMode()).toBe("plan");
    } finally {
      answer.open();
      await closing;
      await f.runtime.disposeAll();
    }
  });

  it("释放整组路由期间不再更新已建引擎或为迟到的构建安装分类器", async () => {
    const entering = gate();
    const finishBuild = gate();
    const closing = gate();
    const release = gate();
    const f = fixture({
      agentFactory: async ({ messageId }, create) => {
        const session = await create();
        f.sessions.push(session);
        if (messageId === "late") { entering.open(); await finishBuild.pending; }
        return session;
      },
    });
    try {
      await f.send("first");
      await f.send("next", { routeId: "next" });
      const parent = f.sessions[0]!;
      const dispose = parent.dispose.bind(parent);
      vi.spyOn(parent, "dispose").mockImplementation(async () => {
        closing.open();
        await release.pending;
        await dispose();
      });
      const late = f.send("late", { routeId: "late" });
      await entering.pending;
      const done = f.runtime.dispose("chat");
      await closing.pending;
      f.update({ permissionMode: "full", permissionClassifier: true });
      finishBuild.open();
      await late;
      release.open();
      await done;
      expect(f.completed).toEqual(["first", "next"]);
      expect(f.sessions.map((session) => session.permission.getMode())).toEqual(["ask", "ask", "ask"]);
      expect(f.classify).not.toHaveBeenCalled();
      expect(f.disposed.sort()).toEqual(["first", "late", "next"]);
    } finally {
      release.open();
      finishBuild.open();
      await f.runtime.disposeAll();
    }
  });
});

it("资源失效只重建对应路由，等待检查时发生异常也不能继续用旧授权", async () => {
  const builds: string[] = [];
  const check = vi.fn(async () => true);
  const f = fixture({
    agentFactory: async (ctx, create) => {
      builds.push(ctx.messageId);
      if (ctx.routeId === "main") ctx.onReuse?.(check);
      return create();
    },
  });
  try {
    await f.send("first");
    await f.send("other", { routeId: "other" });
    await f.send("again");
    check.mockResolvedValueOnce(false);
    await f.send("refresh");
    check.mockRejectedValueOnce(new Error("invalid"));
    await f.send("fresh");
    await f.send("twice", { routeId: "other" });
    expect(builds).toEqual(["first", "other", "refresh", "fresh"]);
    expect(f.disposed).toEqual(["first", "refresh"]);
    expect(f.errors).toEqual([]);
    expect(f.completed).toHaveLength(6);
  } finally { await f.runtime.disposeAll(); }
});

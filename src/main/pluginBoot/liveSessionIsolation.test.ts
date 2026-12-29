import { existsSync } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { Context, createScope } from "@innocenceharness/kernel";
import {
  AgentSession, DEFAULT_SETTINGS, HarnessRuntime, staticSpineSuite, type HarnessSettings, type PermissionAsk,
} from "@innocenceharness/harness-electron";
import type { HarnessEvent } from "@innocenceharness/harness-session";
import { createMockProvider, type MockTurn } from "@innocenceharness/provider-mock";
import { PlanflowPlugin } from "@innocenceharness/plugin-planflow";
import { createHooksPlugin } from "@innocenceharness/plugin-hooks";
import { createPluginBoot } from "./compose";
import { stagingBootPaths } from "../staging-paths";

const paths = stagingBootPaths();
const stages = existsSync(paths.kernelPath) ? ["source", "staged"] : ["source"];

it.each(stages)("旧工作区退出时，普通回合审批先撤销，随后换档也撤销退出钩子的询问 %s", async (stage) => {
  const userRoot = await fs.mkdtemp(path.join(os.tmpdir(), "closing-scope-"));
  const boot = stage === "staged" ? await createPluginBoot({ ...paths, userRoot }) : undefined;
  const root = boot?.root ?? new Context();
  const hooks = boot ? await boot.importPlugin("hooks") as typeof createHooksPlugin : createHooksPlugin;
  const runHook = vi.fn(async () => ({ ok: true as const, output: "" }));
  const old = path.join(userRoot, "old");
  let workspace = old;
  let settings: HarnessSettings = { ...DEFAULT_SETTINGS, permissionMode: "ask" };
  const pending: PermissionAsk[] = [];
  const messages: string[] = [];
  const errors: string[] = [];
  let notifyEnd!: () => void;
  let notifyStop!: () => void;
  let answer!: () => void;
  const end = new Promise<void>((done) => { notifyEnd = done; });
  const stop = new Promise<void>((done) => { notifyStop = done; });
  const late = new Promise<void>((done) => { answer = done; });
  const runtime = new HarnessRuntime({
    settings: () => settings, liveSettings: true, workspaceRootFor: () => workspace,
    sessionScope: () => boot?.createSessionScope() ?? createScope(root),
    sessionSpine: () => boot?.spine ?? staticSpineSuite(),
    providerFactory: () => ({
      id: "fixture",
      async resolveStep() { return { provider: createMockProvider({ turns: [{ text: "Done" }] }) }; },
      async *chat() { throw new Error("Unexpected fallback"); },
    }),
    pluginsForSession: ({ workspaceRoot }) => workspaceRoot === old ? [hooks({
      getWorkspaceRoot: () => workspaceRoot,
      getHooksConfig: async () => [
        { event: "turnEnd", command: "finish" }, { event: "sessionStop", command: "release" },
      ],
      runner: { runHook },
    })] : [],
    hooks: {
      onDelta() {}, onThinking() {}, onTool() {}, onCompleted() {}, log() {},
      onError: (_, __, message) => errors.push(message),
      async askPermission(_, messageId, ask) {
        pending.push(ask);
        messages.push(messageId);
        if (pending.length === 1) notifyEnd();
        else notifyStop();
        await late;
        return "allow";
      },
    },
  });
  const send = (messageId: string) => runtime.send({
    sessionId: "chat", routeId: "main", taskId: "", messageId, text: "Continue",
  });
  try {
    await send("first");
    expect(errors).toEqual([]);
    await end;
    workspace = path.join(userRoot, "new");
    const switched = runtime.send({
      sessionId: "chat", routeId: "main", taskId: "next-task", messageId: "next", text: "Continue",
      origin: { kind: "teammate", taskId: "next-task" },
    });
    await Promise.race([switched, stop]);
    expect(pending).toHaveLength(2);
    expect(messages).toEqual(["first", "first"]);
    expect(pending[1]).toMatchObject({ origin: { kind: "main", routeId: "main" }, workspaceRoot: old });
    expect(pending[0].signal?.aborted).toBe(true);
    expect(pending[1].signal?.aborted).toBe(false);
    const previous = settings;
    settings = { ...settings, permissionMode: "plan" };
    runtime.refreshSettings(previous);
    expect(pending[1].signal?.aborted).toBe(true);
    answer();
    await switched;
    expect(runHook).not.toHaveBeenCalled();
    expect(errors).toEqual([]);
  } finally {
    answer();
    await runtime.disposeAll();
    if (boot) await boot.dispose();
    else await root.fiber.dispose();
    await fs.rm(userRoot, { recursive: true, force: true, maxRetries: 3 });
  }
}, 30_000);

it.each(stages)("共用启动根的活动、空闲和新路由只接收本路由的消息与计划决定 %s", async (stage) => {
  const userRoot = await fs.mkdtemp(path.join(os.tmpdir(), "live-scope-"));
  const boot = stage === "staged" ? await createPluginBoot({ ...paths, userRoot }) : undefined;
  const root = boot?.root ?? new Context();
  const plan = boot ? await boot.importPlugin("planflow") as typeof PlanflowPlugin : PlanflowPlugin;
  const sessions: AgentSession[] = [];
  async function route(turns: MockTurn[]) {
    const events: HarnessEvent[] = [];
    const receipt = vi.fn();
    const scope = boot?.createSessionScope() ?? createScope(root);
    const session = await AgentSession.create({
      scope, spine: boot?.spine ?? staticSpineSuite(), plugins: [plan], workspaceRoot: userRoot,
      provider: createMockProvider({ turns }),
      permission: { liveSettings: true, mode: "plan", decider: { ask: async () => "allow" } },
      permissionEvent: receipt,
    });
    sessions.push(session);
    session.on((event) => events.push(event));
    const tokens = () => events.flatMap((e) => e.type === "token" ? [e.text] : []).join("");
    return { events, receipt, session, tokens };
  }
  try {
    const a = await route([
      { toolCalls: [{ toolName: "plan_submit", args: { plan: "A" } }] },
      { text: "first" }, { text: "second" },
    ]);
    const b = await route([{ text: "other" }]);
    const c = await route([{ text: "last" }]);
    const request = (id: string) => ({ sessionId: "shared-conversation", routeId: id });
    await a.session.run("Submit a plan", undefined, request("main"));
    expect(a.session.permission.isPlanApproved()).toBe(true);
    expect(b.session.permission.isPlanApproved()).toBe(false);
    expect(c.session.permission.isPlanApproved()).toBe(false);
    expect(a.receipt).toHaveBeenCalledOnce();
    expect(b.receipt).not.toHaveBeenCalled();
    expect(b.events).toEqual([]);
    root.emit("harness/event", { type: "token", text: "unattributed" });
    root.emit("harness/event", {
      type: "permission", id: "unknown", toolName: "plan_submit",
      resolution: { decision: "allow", via: "ask", reason: "unattributed" },
    });
    expect(c.session.permission.isPlanApproved()).toBe(false);
    await Promise.all([
      a.session.run("Continue", undefined, request("main")),
      b.session.run("Start", undefined, request("branch")),
    ]);
    expect(a.tokens()).toBe("firstsecond");
    expect(b.tokens()).toBe("other");
    expect(b.events.filter((e) => e.type === "done")).toHaveLength(1);
    expect(c.events).toEqual([]);
    expect(b.session.history[0].parts).toHaveLength(1);
    expect(a.session.permission.isPlanApproved()).toBe(true);
    await a.session.dispose();
    await c.session.run("Start");
    expect(c.session.history[0].parts).toHaveLength(1);
    expect(c.tokens()).toBe("last");
    expect(b.tokens()).toBe("other");
  } finally {
    await Promise.all(sessions.map((session) => session.dispose()));
    if (boot) await boot.dispose();
    else await root.fiber.dispose();
    await fs.rm(userRoot, { recursive: true, force: true, maxRetries: 3 });
  }
}, 30_000);

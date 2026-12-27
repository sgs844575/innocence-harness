import { describe, expect, it } from "vitest";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type {
  AskDecision,
  AskResponse,
  PermissionOrigin,
  PermissionResolution,
  PolicyRule,
} from "@innocenceharness/harness-permissions";
import { parseRuleSpec, PermissionEngine, rulesFromConfig } from "@innocenceharness/harness-permissions";
import type { HarnessEvent } from "@innocenceharness/harness-session";
import type { Delta, Provider } from "@innocenceharness/harness-providers";
import type { SubagentLifecycleEvent } from "@innocenceharness/harness-agent";
import { createMockProvider } from "@innocenceharness/provider-mock";
import {
  AgentSession,
  DEFAULT_SETTINGS,
  HarnessRuntime,
  staticSpineSuite,
  type HarnessSettings,
  type LiveToolPart,
  type PermissionAsk,
  type PermissionOriginContext,
  type RuntimeHooks,
  type RuntimePermissionEvent,
  type RuntimeSendRequest,
} from "../src";
import type { HarnessPlugin } from "../src/registry";

const readRequest = {
  toolName: "Read",
  resource: { action: "read", kind: "path", scope: "guide.md" },
  args: { path: "guide.md" },
} as const;

const readMeta = { readOnly: true, sideEffect: "none" } as const;
const writeMeta = { readOnly: false, sideEffect: "paths" } as const;
const taskId = "task-approval";
const routeId = "route-review";

type Hooks = RuntimeHooks & {
  asks: Array<{ sessionId: string; messageId: string; ask: PermissionAsk }>;
  permissions: RuntimePermissionEvent[];
  tools: LiveToolPart[];
  lifecycle: SubagentLifecycleEvent[];
  logs: Array<{ level: string; message: string; data: unknown }>;
};

function hooks(answer: AskResponse | AskDecision): Hooks {
  const asks: Hooks["asks"] = [];
  const permissions: Hooks["permissions"] = [];
  const tools: Hooks["tools"] = [];
  const lifecycle: Hooks["lifecycle"] = [];
  const logs: Hooks["logs"] = [];
  return {
    asks,
    permissions,
    tools,
    lifecycle,
    logs,
    onDelta: () => {},
    onTool: (_sessionId, _messageId, part) => tools.push(part),
    onThinking: () => {},
    onCompleted: () => {},
    onError: () => {},
    askPermission: async (sessionId, messageId, ask) => {
      const entry = { sessionId, messageId, ask };
      asks.push(entry);
      return answer;
    },
    onPermission: (_sessionId, _messageId, event) => permissions.push(event),
    onSubagentLifecycle: (event) => lifecycle.push(event),
    log: (level, message, data) => logs.push({ level, message, data }),
  };
}

async function inTemporaryWorkspace(run: (workspaceRoot: string) => Promise<void>): Promise<void> {
  const workspaceRoot = await fs.mkdtemp(path.join(os.tmpdir(), "innocence-approvals-"));
  try {
    await run(workspaceRoot);
  } finally {
    await fs.rm(workspaceRoot, { recursive: true, force: true });
  }
}

function routeRequest(messageId = "message-approval", origin?: PermissionOrigin): RuntimeSendRequest {
  return {
    sessionId: "session-approval",
    taskId,
    routeId,
    text: "Read the guide",
    messageId,
    ...(origin ? { origin } : {}),
  };
}

function readToolPlugin(): HarnessPlugin {
  return {
    name: "approval-read-tool",
    activate(ctx) {
      ctx.registerTool({
        name: "Read",
        description: "Read a guide for the approval test",
        readOnly: true,
        sideEffect: "none",
        parameters: { type: "object" },
        permissionResource: () => readRequest.resource,
        async execute() {
          return { content: "guide" };
        },
      });
    },
  };
}

function runtimeWithProbe(
  settingsRoot: string,
  effectiveRoot: string,
  recorded: Hooks,
  permissionOriginFor?: (context: PermissionOriginContext) => PermissionOrigin | undefined,
): HarnessRuntime {
  const settings: HarnessSettings = {
    ...DEFAULT_SETTINGS,
    workspaceRoot: settingsRoot,
    permissionMode: "ask",
  };
  return new HarnessRuntime({
    settings: () => settings,
    hooks: recorded,
    workspaceRootFor: () => effectiveRoot,
    ...(permissionOriginFor ? { permissionOriginFor } : {}),
    pluginsForSession: () => [readToolPlugin()],
    providerFactory: () => createMockProvider({
      turns: [
        { toolCalls: [{ toolName: "Read", args: { path: "guide.md" } }] },
        { text: "done" },
        { toolCalls: [{ toolName: "Read", args: { path: "guide.md" } }] },
        { text: "done" },
      ],
    }),
    sessionSpine: () => staticSpineSuite(),
  });
}

function testSession(
  workspaceRoot: string,
  permission: Parameters<typeof AgentSession.create>[0]["permission"],
  plugins: HarnessPlugin[] = [],
): Promise<AgentSession> {
  return AgentSession.create({
    allowStaticSpine: true,
    plugins,
    workspaceRoot,
    permission,
    provider: createMockProvider({ turns: [{ text: "done" }] }),
  });
}

describe("G-04 WP3b runtime approvals", () => {
  it("AC-3/19: binds each ask to the current message, effective workspace and resolved origin", async () => {
    await inTemporaryWorkspace(async (settingsRoot) => {
      const recorded = hooks("allow");
      const effectiveRoot = path.join(settingsRoot, "worktree");
      await fs.mkdir(effectiveRoot);
      const explicitOrigin: PermissionOrigin = { kind: "main", routeId, taskId };
      const overrideContexts: PermissionOriginContext[] = [];
      const runtime = runtimeWithProbe(settingsRoot, effectiveRoot, recorded, (context) => {
        overrideContexts.push(context);
        return { kind: "teammate", routeId: context.routeId, taskId: context.taskId };
      });
      try {
        const canonicalBefore = structuredClone(readRequest);
        await runtime.send(routeRequest("message-1", explicitOrigin));
        await runtime.send(routeRequest("message-2"));

        expect(recorded.asks, JSON.stringify(recorded.logs)).toHaveLength(2);
        expect(recorded.asks[0]!.ask.call.toolName).toBe("Read");
        expect(recorded.permissions, JSON.stringify(recorded.logs)).toHaveLength(2);
        expect(recorded.asks[0]).toMatchObject({
          sessionId: "session-approval",
          messageId: "message-1",
          ask: {
            call: { ...readRequest, origin: explicitOrigin },
            origin: explicitOrigin,
            workspaceRoot: effectiveRoot,
          },
        });
        expect(recorded.asks[1]).toMatchObject({
          sessionId: "session-approval",
          messageId: "message-2",
          ask: {
            call: {
              ...readRequest,
              origin: { kind: "teammate", routeId, taskId },
            },
            origin: { kind: "teammate", routeId, taskId },
            workspaceRoot: effectiveRoot,
          },
        });
        expect(overrideContexts).toEqual([{
          sessionId: "session-approval",
          routeId,
          taskId,
          messageId: "message-2",
          workspaceRoot: effectiveRoot,
        }]);
        expect(readRequest).toEqual(canonicalBefore);
      } finally {
        await runtime.disposeAll();
      }
    });
  });

  it("AC-3/19: resolves a frozen request fallback locally on every send without mutating it", async () => {
    await inTemporaryWorkspace(async (workspaceRoot) => {
      const recorded = hooks("allow");
      let resolvedKind: PermissionOrigin["kind"] = "teammate";
      const overrideContexts: PermissionOriginContext[] = [];
      const runtime = runtimeWithProbe(workspaceRoot, workspaceRoot, recorded, (context) => {
        overrideContexts.push(context);
        return { kind: resolvedKind, routeId: context.routeId, taskId: context.taskId };
      });
      const request = Object.freeze(routeRequest("frozen-message"));
      try {
        await runtime.send(request);
        resolvedKind = "background";
        await runtime.send(request);

        expect(request).not.toHaveProperty("origin");
        expect(overrideContexts.map((context) => context.messageId)).toEqual([
          "frozen-message",
          "frozen-message",
        ]);
        expect(recorded.asks.map(({ ask }) => ask.origin)).toEqual([
          { kind: "teammate", routeId, taskId },
          { kind: "background", routeId, taskId },
        ]);
        expect(recorded.permissions.map(({ origin }) => origin)).toEqual([
          { kind: "teammate", routeId, taskId },
          { kind: "background", routeId, taskId },
        ]);
      } finally {
        await runtime.disposeAll();
      }
    });
  });

  it("AC-3: relays the live ask signal without serializing it into permission receipts", async () => {
    await inTemporaryWorkspace(async (workspaceRoot) => {
      const recorded = hooks("allow");
      const runtime = runtimeWithProbe(workspaceRoot, workspaceRoot, recorded);
      try {
        await runtime.send(routeRequest("message-signal", { kind: "main", routeId, taskId }));
        expect(recorded.asks[0]!.ask.signal).toBeInstanceOf(AbortSignal);
        expect(recorded.asks[0]!.ask.signal?.aborted).toBe(false);
        expect(recorded.permissions[0]).not.toHaveProperty("signal");
        expect(recorded.permissions[0]!.resolution).not.toHaveProperty("signal");
      } finally {
        await runtime.disposeAll();
      }
    });
  });

  it("AC-3: attributes a nested child ask to the actual child while sharing the parent engine", async () => {
    await inTemporaryWorkspace(async (workspaceRoot) => {
      const recorded = hooks("allow");
      let childCalls = 0;
      const childSystem = "You are a test child.";
      let childStep = 0;
      const parentProvider: Provider = {
        id: "parent-approval-test",
        async *chat(request): AsyncIterable<Delta> {
          if (request.system === childSystem) {
            childStep += 1;
            if (childStep === 1) {
              yield { type: "toolCall", id: "child-read", toolName: "Read", args: { path: "guide.md" } };
            } else {
              yield { type: "text", text: "child done" };
            }
            return;
          }
          yield { type: "text", text: "parent done" };
        },
      };
      const parentSession = await AgentSession.create({
        allowStaticSpine: true,
        plugins: [readToolPlugin()],
        workspaceRoot,
        permission: {
          mode: "ask",
          decider: {
            ask: async (request, signal) => {
              childCalls += 1;
              return recorded.askPermission("session-approval", "child-message", {
                requestId: "child-ask",
                call: request,
                workspaceRoot,
                origin: request.origin,
                ...(signal ? { signal } : {}),
              });
            },
          },
        },
        provider: parentProvider,
        lifecycle: { emit: (event) => recorded.lifecycle.push(event) },
        permissionEvent: (event) => recorded.permissions.push(event),
      });
      try {
        const childRun = parentSession.spawner.run({
          systemPrompt: childSystem,
          tools: ["Read"],
          prompt: "Read the guide",
          parentScope: {
            sessionId: "session-approval",
            routeId,
            taskId,
            toolName: "SpawnProbe",
            invocationId: "spawn-invocation",
          },
        });
        await childRun;
        expect(childCalls).toBe(1);
        const childOrigin = recorded.asks[0]!.ask.call.origin;
        expect(recorded.logs, JSON.stringify(recorded.lifecycle)).toEqual([]);
        expect(childOrigin).toMatchObject({ kind: "subagent", childId: expect.any(String), routeId, taskId });
        expect(childOrigin?.childId).not.toBe("");
        expect(recorded.lifecycle.some((event) => event.childId === childOrigin?.childId)).toBe(true);
        const receipt = recorded.permissions.find((event) => event.id === "child-read");
        expect(receipt).toMatchObject({
          id: "child-read",
          toolName: "Read",
          origin: childOrigin,
          resolution: { decision: "allow", via: "ask" },
        });
        expect(receipt?.resolution).not.toHaveProperty("reason");
        expect(recorded.asks[0]).toMatchObject({
          sessionId: "session-approval",
          ask: {
            origin: childOrigin,
            workspaceRoot,
          },
        });
      } finally {
        await parentSession.dispose();
      }
    });
  });

  it("子代理预审转人工时调用、询问、决定和结果共用一次执行编号，理由与附注不进入生命周期", async () => {
    await inTemporaryWorkspace(async (workspaceRoot) => {
      const note = "private-denial-note";
      const precheck = { decision: "ask", fallback: "undecided", reason: "private-precheck-reason" } as const;
      const recorded = hooks({ response: "deny", note });
      let first = true;
      let modelHistory = "";
      const parent = await AgentSession.create({
        allowStaticSpine: true,
        workspaceRoot,
        plugins: [readToolPlugin()],
        provider: {
          id: "child-precheck",
          async *chat(request): AsyncIterable<Delta> {
            if (first) {
              first = false;
              yield { type: "toolCall", id: "read", toolName: "Read", args: { path: "guide.md" } };
            } else {
              modelHistory = JSON.stringify(request.messages);
              yield { type: "text", text: "Done" };
            }
          },
        },
        permission: {
          mode: "ask",
          classifier: { classify: async () => undefined, classifyDetailed: async () => precheck },
          decider: { ask: (call) => recorded.askPermission("parent", "message", { requestId: "ask", call }) },
        },
        logger: recorded.log,
        lifecycle: { emit: (event) => recorded.lifecycle.push(event) },
        permissionEvent: (event) => recorded.permissions.push(event),
      });
      try {
        await parent.spawner.run({
          systemPrompt: "Read the requested guide.",
          prompt: "Read guide.md.",
          tools: ["Read"],
          parentScope: { sessionId: "parent", toolName: "Task", invocationId: "spawn" },
        });
        const activities = recorded.lifecycle.filter((event) => event.tool);
        const invocationId = activities[0]?.tool?.invocationId;
        expect(invocationId).toEqual(expect.any(String));
        expect(invocationId).not.toBe("spawn");
        expect(activities.map((event) => event.tool)).toMatchObject([
          { name: "Read", phase: "call", invocationId },
          { name: "Read", phase: "result", invocationId, isError: true },
        ]);
        const origin = { kind: "subagent", childId: activities[0]!.childId };
        expect(recorded.asks).toMatchObject([{ ask: { call: { origin, invocationId, precheck } } }]);
        expect(recorded.permissions).toMatchObject([{
          id: "read", invocationId, origin, resolution: { decision: "deny", via: "ask", precheck },
        }]);
        expect(modelHistory).toContain(note);
        expect(modelHistory).not.toContain(precheck.reason);
        expect(JSON.stringify(recorded.permissions)).not.toContain(note);
        const visible = JSON.stringify([recorded.lifecycle, recorded.logs]);
        expect(visible).not.toContain(precheck.reason);
        expect(visible).not.toContain(note);
      } finally {
        await parent.dispose();
      }
    });
  });

  it("AC-3/13: cancels a real child while it awaits an ask and settles without leaking the note", async () => {
    await inTemporaryWorkspace(async (workspaceRoot) => {
      const recorded = hooks("allow");
      const abort = new AbortController();
      let askStarted!: () => void;
      const started = new Promise<void>((resolve) => { askStarted = resolve; });
      let releaseAsk!: (answer: AskResponse | AskDecision) => void;
      recorded.askPermission = async (sessionId, messageId, ask) => {
        const entry = { sessionId, messageId, ask };
        recorded.asks.push(entry);
        ask.signal?.addEventListener("abort", () => releaseAsk("deny"), { once: true });
        askStarted();
        return new Promise<AskResponse | AskDecision>((resolve) => { releaseAsk = resolve; });
      };
      let childStep = 0;
      const childSystem = "You are a cancelled test child.";
      const provider: Provider = {
        id: "cancel-child-test",
        async *chat(request): AsyncIterable<Delta> {
          if (request.system !== childSystem) {
            yield { type: "text", text: "parent done" };
            return;
          }
          childStep += 1;
          if (childStep === 1) {
            yield { type: "toolCall", id: "cancelled-child-read", toolName: "Read", args: { path: "guide.md" } };
          } else {
            yield { type: "text", text: "child should not continue" };
          }
        },
      };
      const session = await AgentSession.create({
        allowStaticSpine: true,
        plugins: [readToolPlugin()],
        workspaceRoot,
        provider,
        permission: {
          mode: "ask",
          decider: {
            ask: async (request, signal) => {
              if (signal?.aborted) throw signal.reason ?? new Error("cancelled");
              return recorded.askPermission("session-cancel", "child-message", {
                requestId: "cancel-ask",
                call: request,
                workspaceRoot,
                origin: request.origin,
                signal,
              });
            },
          },
        },
      });
      try {
        const child = session.spawner.run({
          systemPrompt: childSystem,
          tools: ["Read"],
          prompt: "Read the guide",
          parentScope: {
            sessionId: "session-cancel",
            routeId,
            taskId,
            toolName: "SpawnProbe",
            invocationId: "cancel-spawn",
          },
          signal: abort.signal,
        });
        const observed = child.then(
          (result) => ({ status: "completed", result }),
          (error: unknown) => ({ status: "rejected", error }),
        );
        await started;
        expect(recorded.asks).toHaveLength(1);
        const origin = recorded.asks[0]!.ask.call.origin;
        expect(origin).toMatchObject({ kind: "subagent", childId: expect.any(String), routeId, taskId });
        expect(recorded.asks[0]!.ask.signal?.aborted).toBe(false);
        expect(recorded.asks[0]!.ask.signal).not.toBe(abort.signal);
        abort.abort(new Error("cancel child ask"));
        const outcome = await observed;
        expect(outcome).toMatchObject({
          status: "completed",
          result: { completion: { finishReason: "aborted", aborted: true } },
        });
        expect(recorded.asks[0]!.ask.signal?.aborted).toBe(true);
        expect(recorded.permissions).toEqual([]);
        expect(recorded.logs).toEqual([]);
      } finally {
        releaseAsk?.("deny");
        await session.dispose();
      }
    });
  });

  it("AC-3/19: reuses a background route for the next normal main turn without stale origin or message id", async () => {
    await inTemporaryWorkspace(async (workspaceRoot) => {
      const recorded = hooks("allow");
      const runtime = runtimeWithProbe(workspaceRoot, workspaceRoot, recorded);
      try {
        await runtime.send(routeRequest("background-message", { kind: "background", routeId, taskId }));
        await runtime.send(routeRequest("main-message"));
        expect(recorded.asks.map(({ messageId, ask }) => ({ messageId, origin: ask.origin }))).toEqual([
          { messageId: "background-message", origin: { kind: "background", routeId, taskId } },
          { messageId: "main-message", origin: { kind: "main", routeId, taskId } },
        ]);
        expect(recorded.permissions.map(({ origin }) => origin)).toEqual([
          { kind: "background", routeId, taskId },
          { kind: "main", routeId, taskId },
        ]);
      } finally {
        await runtime.disposeAll();
      }
    });
  });

  it("AC-13: keeps a structured denial note only in that call's tool result", async () => {
    await inTemporaryWorkspace(async (workspaceRoot) => {
      const note = "  需要先检查来源\n第二行  ";
      const recorded = hooks({ response: "deny", note } satisfies AskDecision);
      const runtime = runtimeWithProbe(workspaceRoot, workspaceRoot, recorded);
      try {
        await runtime.send(routeRequest("message-note", { kind: "main", routeId, taskId }));

        expect(recorded.asks).toHaveLength(1);
        expect(recorded.permissions).toHaveLength(1);
        expect(recorded.permissions[0]).toMatchObject({
          id: "call_1",
          origin: { kind: "main", routeId, taskId },
          resolution: { decision: "deny", via: "ask" },
        });
        const result = recorded.tools.find((part) => part.type === "toolResult");
        expect(result).toMatchObject({ type: "toolResult", isError: true });
        const content = result?.type === "toolResult" ? result.content : "";
        const noteOffset = content.indexOf(note);
        expect(noteOffset).toBeGreaterThan(0);
        expect(content.slice(0, noteOffset)).toMatch(/permission denied/i);
        expect(content.split(note)).toHaveLength(2);
        expect(recorded.permissions).toHaveLength(1);
        expect(JSON.stringify(recorded.permissions)).not.toContain(note);
        expect(JSON.stringify(recorded.logs)).not.toContain(note);
      } finally {
        await runtime.disposeAll();
      }
    });
  });

  it("AC-3/13: forwards permission receipts with origin and source but without reason text", async () => {
    const recorded = hooks("deny");
    const note = "  需要先检查来源\n第二行  ";
    const origin: PermissionOrigin = { kind: "main", routeId, taskId };
    const event: HarnessEvent = {
      type: "permission",
      id: "call-receipt",
      toolName: "Read",
      origin,
      resolution: {
        decision: "allow",
        via: "sessionGrant",
        source: "session",
        reason: `Session grant.\n\nUser note:\n${note}`,
      } satisfies PermissionResolution,
    };
    const { forwardHarnessEvent } = await import("../src/runtime-events");
    forwardHarnessEvent(recorded, "session-approval", "message-approval", event);
    expect(recorded.permissions).toEqual([{
      type: "permission",
      id: "call-receipt",
      toolName: "Read",
      origin,
      resolution: { decision: "allow", via: "sessionGrant", source: "session" },
    }]);
    expect(JSON.stringify(recorded.permissions)).not.toContain(note);
  });

  it("AC-12/19: marks session-injected project rules separately from plugin rules", async () => {
    const session = await testSession("D:/tmp", {
      mode: "ask",
      decider: { ask: async () => "allow" },
      projectConfig: { allow: ["Read"] },
    }, [{
      name: "plugin-policy",
      activate(ctx) {
        ctx.registerPolicyRule({ ...parseRuleSpec("Write", "deny"), source: "plugin" });
      },
    }]);
    try {
      expect(await session.permission.resolve(readRequest, readMeta)).toMatchObject({
        decision: "allow",
        via: "allowRule",
        source: "project",
      });
      expect(await session.permission.resolve({
        toolName: "Write",
        resource: { action: "write", kind: "path", scope: "guide.md" },
        args: { path: "guide.md" },
      }, writeMeta)).toMatchObject({ decision: "deny", via: "denyRule", source: "plugin" });
    } finally {
      await session.dispose();
    }
  });

  it("AC-12: refreshes a live project-policy wrapper while preserving plugin rules, session grants and plan status", async () => {
    const asked: unknown[] = [];
    const engine = new PermissionEngine({
      mode: "ask",
      decider: { ask: async (request) => { asked.push(request); return "allow"; } },
    });
    let projectRules: PolicyRule[] = rulesFromConfig({ allow: ["Read"] })
      .map((rule) => ({ ...rule, source: "project" }));
    const pluginRule: PolicyRule = { ...parseRuleSpec("Write", "deny"), source: "plugin" };
    const projectWrapper: PolicyRule = {
      name: "live-project-policy",
      source: "project",
      match(call) {
        for (const rule of projectRules) {
          const vote = rule.match(call);
          if (vote !== "skip") return vote;
        }
        return "skip";
      },
    };
    engine.addRules([pluginRule, projectWrapper]);
    engine.grantSession("Probe\u0000read\u0000test\u0000probe");
    engine.setMode("plan");
    engine.approvePlan();

    expect(await engine.resolve(readRequest, readMeta)).toMatchObject({
      decision: "allow",
      via: "allowRule",
      source: "project",
    });
    projectRules = rulesFromConfig({ allow: ["Read(other.md)"] })
      .map((rule) => ({ ...rule, source: "project" }));
    expect(await engine.resolve(readRequest, readMeta)).toMatchObject({ decision: "allow", via: "ask" });
    expect(await engine.resolve({
      toolName: "Read",
      resource: { action: "read", kind: "path", scope: "other.md" },
      args: { path: "other.md" },
    }, readMeta)).toMatchObject({ decision: "allow", via: "allowRule", source: "project" });
    expect(await engine.resolve({
      toolName: "Write",
      resource: { action: "write", kind: "path", scope: "guide.md" },
      args: { path: "guide.md" },
    }, writeMeta)).toMatchObject({ decision: "deny", via: "denyRule", source: "plugin" });
    expect(await engine.resolve({
      toolName: "Probe",
      resource: { action: "read", kind: "test", scope: "probe" },
      args: {},
    }, readMeta)).toMatchObject({ decision: "allow", via: "sessionGrant", source: "session" });
    expect(await engine.resolve({
      toolName: "Edit",
      resource: { action: "write", kind: "path", scope: "guide.md" },
      args: { path: "guide.md" },
    }, writeMeta)).toMatchObject({ decision: "allow", via: "ask" });
    expect(engine.getMode()).toBe("plan");
    expect(asked).toHaveLength(2);
  });

  it("AC-5/19: asks for each plan separately and keeps subsequent writes on regular authorization", async () => {
    const decisions: AskResponse[] = ["allow", "deny"];
    const asked: string[] = [];
    const engine = new PermissionEngine({
      mode: "plan",
      decider: {
        ask: async (request) => {
          asked.push(String(request.args.plan));
          return decisions[asked.length - 1] ?? "deny";
        },
      },
    });
    engine.addRules([{ ...parseRuleSpec("plan_submit", "allow"), source: "project" }]);
    engine.grantSession("Write\u0000write\u0000path\u0000guide.md");
    const plan = (text: string) => ({
      toolName: "plan_submit",
      resource: { action: "submit", kind: "plan", scope: "plan" },
      args: { plan: text },
    });
    expect(await engine.resolve(plan("Plan A"), writeMeta)).toMatchObject({ decision: "allow", via: "ask" });
    engine.approvePlan();
    expect(await engine.resolve(plan("Plan B"), writeMeta)).toMatchObject({ decision: "deny", via: "ask" });
    expect(await engine.resolve({
      toolName: "Write",
      resource: { action: "write", kind: "path", scope: "guide.md" },
      args: { path: "guide.md" },
    }, writeMeta)).toMatchObject({ decision: "allow", via: "sessionGrant" });
    expect(asked).toEqual(["Plan A", "Plan B"]);
    expect(engine.getMode()).toBe("plan");
  });

  it("AC-19: keeps string approval responses and legacy events without inferred source or origin", async () => {
    const recorded = hooks("allow");
    const session = await testSession("D:/tmp", {
      mode: "ask",
      decider: {
        ask: async (request) => recorded.askPermission("legacy-session", "legacy-message", {
          requestId: "legacy-ask",
          call: request,
        }),
      },
    });
    try {
      const resolution = await session.permission.resolve(readRequest, readMeta);
      expect(resolution).toMatchObject({ decision: "allow", via: "ask" });
      expect(resolution).not.toHaveProperty("source");
      expect(recorded.asks).toHaveLength(1);
      expect(recorded.asks[0]!.messageId).toBe("legacy-message");

      const { forwardHarnessEvent } = await import("../src/runtime-events");
      forwardHarnessEvent(recorded, "legacy-session", "legacy-message", {
        type: "permission",
        id: "legacy-call",
        toolName: "Read",
        resolution,
      });
      expect(recorded.permissions).toEqual([{
        type: "permission",
        id: "legacy-call",
        toolName: "Read",
        resolution: { decision: "allow", via: "ask" },
      }]);
      expect(recorded.permissions[0]).not.toHaveProperty("origin");
      expect(recorded.permissions[0]!.resolution).not.toHaveProperty("source");
    } finally {
      await session.dispose();
    }
  });
});

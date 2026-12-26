import { describe, expect, it, vi } from "vitest";
import { Context } from "@innocenceharness/kernel";
import { ToolsPlugin, type Tool } from "@innocenceharness/harness-tools";
import {
  PermissionEngine,
  type AskDecision,
  type AskResponse,
  type PermissionAuditEntry,
  type PermissionOrigin,
} from "@innocenceharness/harness-permissions";
import type { Delta, Provider } from "@innocenceharness/harness-providers";
import { textMessage, type HarnessEvent, type Message } from "@innocenceharness/harness-session";
import { createRunLoop, runLoop } from "../src";

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

function scriptedProvider(): Provider {
  let calls = 0;
  return {
    id: "scripted",
    async *chat(): AsyncIterable<Delta> {
      calls += 1;
      if (calls > 1) throw new Error("scripted provider exhausted its finite turns");
      yield { type: "toolCall", id: "call-1", toolName: "ReadCall", args: { path: "src/a.ts" } };
    },
  };
}

function readTool(): Tool & { calls: number } {
  const tool = {
    name: "ReadCall",
    description: "Read",
    readOnly: true,
    sideEffect: "none" as const,
    parameters: { type: "object" },
    calls: 0,
    permissionResource: () => ({ action: "read", kind: "test", scope: "Read" }),
    async execute() {
      tool.calls += 1;
      return { content: "read" };
    },
  };
  return tool;
}

async function setup(permission: PermissionEngine) {
  const kernel = new Context();
  await kernel.plugin(ToolsPlugin);
  const tool = readTool();
  kernel.tools.register(tool);
  const events: HarnessEvent[] = [];
  const history: Message[] = [];
  const loop = createRunLoop({
    tools: kernel.tools,
    provider: scriptedProvider(),
    permission,
    history,
    systemPrompt: "test",
    workspaceRoot: "/tmp/ws",
    onEvent: (event) => events.push(event),
  });
  return { tool, events, history, run: loop };
}

function resultsOf(history: Message[]) {
  return history.flatMap((message) =>
    message.parts.filter((part) => part.type === "toolResult"),
  );
}

describe("loop permission abort propagation", () => {
  it("passes the actual main-run signal to the decider", async () => {
    const controller = new AbortController();
    let askSignal: AbortSignal | undefined;
    const permission = new PermissionEngine({
      mode: "ask",
      decider: {
        ask: async (_request, signal) => {
          askSignal = signal;
          return "allow";
        },
      },
    });
    const { tool, run } = await setup(permission);

    await run(textMessage("user", "read"), { signal: controller.signal });

    expect(askSignal).toBe(controller.signal);
    expect(tool.calls).toBe(1);
  });

  it("passes a subagent run signal with its origin unchanged", async () => {
    const controller = new AbortController();
    const origin: PermissionOrigin = { kind: "subagent", childId: "child-1" };
    let askSignal: AbortSignal | undefined;
    const permission = new PermissionEngine({
      mode: "ask",
      decider: {
        ask: async (_request, signal) => {
          askSignal = signal;
          return "allow";
        },
      },
    });
    const { tool, events, run } = await setup(permission);

    await run(textMessage("user", "read"), {
      signal: controller.signal,
      permissionOrigin: origin,
    });

    expect(askSignal).toBe(controller.signal);
    expect(tool.calls).toBe(1);
    expect(events.find((event) => event.type === "permission")).toMatchObject({ origin });
  });

  it("does not issue a late ask after the run is aborted", async () => {
    const controller = new AbortController();
    const ask = deferred<AskResponse | AskDecision>();
    let askCalls = 0;
    let askSignal: AbortSignal | undefined;
    const permission = new PermissionEngine({
      mode: "ask",
      decider: {
        ask: async (_request, signal) => {
          askCalls += 1;
          askSignal = signal;
          return ask.promise;
        },
      },
    });
    const tool = readTool();
    const kernel = new Context();
    await kernel.plugin(ToolsPlugin);
    kernel.tools.register(tool);
    const events: HarnessEvent[] = [];
    const history: Message[] = [];
    const loop = createRunLoop({
      tools: kernel.tools,
      provider: scriptedProvider(),
      permission,
      history,
      systemPrompt: "test",
      workspaceRoot: "/tmp/ws",
      onEvent: (event) => events.push(event),
    });

    const pending = loop(textMessage("user", "read"), { signal: controller.signal });
    await vi.waitFor(() => expect(askCalls).toBe(1));
    controller.abort();

    await expect(pending).resolves.toMatchObject({ aborted: true, turns: 1 });
    ask.resolve("allow");
    await Promise.resolve();
    expect(askCalls).toBe(1);
    expect(askSignal).toBe(controller.signal);
    expect(tool.calls).toBe(0);
    expect(events.some((event) => event.type === "permission")).toBe(false);
    expect(resultsOf(history)[0]).toMatchObject({ isError: true });
    expect(JSON.stringify(events)).not.toContain("signal");
  });

  it("reports an already-aborted permission check without authorizing or auditing", async () => {
    const controller = new AbortController();
    const audit: PermissionAuditEntry[] = [];
    const permission = new PermissionEngine({
      mode: "ask",
      decider: { ask: async () => "allow" },
      audit: (entry) => audit.push(entry),
    });
    const { run, events, history } = await setup(permission);
    controller.abort();

    const result = await run(textMessage("user", "read"), { signal: controller.signal });

    expect(result.aborted).toBe(true);
    expect(audit).toHaveLength(0);
    expect(events.some((event) => event.type === "permission")).toBe(false);
    expect(resultsOf(history)).toEqual([]);
    expect(JSON.stringify(events)).not.toContain("signal");
  });

  it("passes the direct runLoop signal through the same permission path", async () => {
    const controller = new AbortController();
    let askSignal: AbortSignal | undefined;
    const permission = new PermissionEngine({
      mode: "ask",
      decider: {
        ask: async (_request, signal) => {
          askSignal = signal;
          return "allow";
        },
      },
    });
    const tool = readTool();
    const kernel = new Context();
    await kernel.plugin(ToolsPlugin);
    kernel.tools.register(tool);
    const history: Message[] = [];

    await runLoop(history, textMessage("user", "read"), {
      provider: scriptedProvider(),
      tools: kernel.tools,
      permission,
      systemPrompt: "test",
      workspaceRoot: "/tmp/ws",
      signal: controller.signal,
      onEvent: () => {},
    });

    expect(askSignal).toBe(controller.signal);
    expect(tool.calls).toBe(1);
  });
});

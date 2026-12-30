import { describe, expect, it } from "vitest";
import { Context } from "@innocenceharness/kernel";
import { PermissionEngine, type PermissionRequest } from "@innocenceharness/harness-permissions";
import type { Delta, Provider } from "@innocenceharness/harness-providers";
import { textMessage, type HarnessEvent, type Message } from "@innocenceharness/harness-session";
import { ToolsPlugin } from "@innocenceharness/harness-tools";
import { runLoop } from "../src";

function call(path: string, toolName = "Read"): Delta {
  return { type: "toolCall", id: "repeat", toolName, args: { path } };
}

async function scenario(provider: Provider, child = false) {
  const controller = new AbortController();
  const kernel = new Context();
  const events: HarnessEvent[] = [];
  const history: Message[] = [];
  const asks: PermissionRequest[] = [];
  const executed = new Map<string, string>();
  let release!: () => void;
  const slow = new Promise<void>((resolve) => { release = resolve; });
  await kernel.plugin(ToolsPlugin);
  kernel.tools.register({
    name: "Read", description: "Read a file.", readOnly: true, sideEffect: "none",
    parameters: { type: "object" },
    permissionResource: ({ path }) => {
      if (path === "invalid") throw new Error("Invalid path");
      return { action: "read", kind: "path", scope: String(path) };
    },
    async execute({ path }, ctx) {
      if (path === "slow") await slow;
      executed.set(ctx.scope.invocationId, String(path));
      if (path === "timeout") return { content: "unavailable", isError: true, outcome: "timeout" };
      if (path === "error") return { content: "AbortError: cancelled", isError: true };
      if (path === "interrupted") {
        controller.abort();
        return { content: "partial output", isError: true, outcome: "aborted" };
      }
      if (path === "late") controller.abort();
      return { content: String(path) };
    },
  });
  const permission = new PermissionEngine({
    mode: "ask",
    decider: {
      async ask(request) {
        asks.push(request);
        return request.args.path === "denied" ? { response: "deny", note: "only denied" } : "allow";
      },
    },
  });
  try {
    await runLoop(history, textMessage("user", "test"), {
      provider, permission, tools: kernel.tools, systemPrompt: "", workspaceRoot: "/tmp",
      permissionOrigin: child ? { kind: "subagent", childId: "child" } : { kind: "main" },
      signal: controller.signal,
      onEvent: (event) => {
        events.push(event);
        if (event.type === "toolResult" && event.content === "fast") release();
        if (event.type === "toolCall" && event.call.args.path === "cancel") controller.abort();
      },
    });
  } finally {
    await kernel.fiber.dispose();
  }
  const calls = events.filter((event) => event.type === "toolCall");
  const results = events.filter((event) => event.type === "toolResult");
  const permissions = events.filter((event) => event.type === "permission");
  const parts = history.flatMap((message) => message.parts);
  const savedCalls = parts.filter((part) => part.type === "toolCall");
  const savedResults = parts.filter((part) => part.type === "toolResult");
  const ids = calls.map((event) => event.invocationId);
  expect(ids.every(Boolean)).toBe(true);
  expect(new Set(ids).size).toBe(calls.length);
  expect(results.map((event) => event.invocationId).sort()).toEqual([...ids].sort());
  if (child) {
    expect(JSON.stringify(history)).not.toContain("invocationId");
    expect(savedResults.every(result => !("outcome" in result))).toBe(true);
  } else {
    expect(savedCalls.map((part) => part.invocationId)).toEqual(ids);
    expect(savedResults.map((part) => part.invocationId)).toEqual(ids);
    expect(savedResults.map(part => part.outcome)).toEqual(ids.map(id =>
      results.find(event => event.invocationId === id)!.outcome));
  }
  return { calls, results, permissions, asks, executed, savedResults, ids };
}

describe("工具调用实例关联", () => {
  it.each([
    ["interrupted", "aborted"], ["late", "success"], ["timeout", "timeout"], ["error", "error"],
  ])("工具主动返回 %s 时只采用实际终态，正文和迟到的信号不改变结论", async (path, outcome) => {
    let sent = false;
    const run = await scenario({
      id: "scripted",
      async *chat() {
        if (!sent) {
          sent = true;
          yield call(path);
        } else yield { type: "text", text: "done" };
      },
    });
    expect(run.results).toMatchObject([{ outcome }]);
    expect(run.savedResults).toMatchObject([{ outcome }]);
    expect(run.executed.size).toBe(1);
    expect(run.asks).toHaveLength(1);
  });

  it("同批与跨步重号，结果乱序、拒绝附注和人工回执按实例对应，模型仍使用原编号", async () => {
    let step = 0;
    let requestParts: Message["parts"] = [];
    const run = await scenario({
      id: "scripted",
      async *chat({ messages }) {
        if (++step === 1) {
          yield call("slow");
          yield call("denied");
          yield call("fast");
        } else if (step === 2) {
          yield call("last");
        } else {
          requestParts = messages.flatMap((message) => message.parts);
          yield { type: "text", text: "done" };
        }
      },
    });
    const { ids, asks, results, permissions, executed, savedResults } = run;
    expect(ids).toHaveLength(4);
    expect(asks.map((ask) => ask.invocationId)).toEqual(ids);
    expect(asks.map((ask) => ask.resource.scope)).toEqual(["slow", "denied", "fast", "last"]);
    expect(permissions.map((event) => event.invocationId)).toEqual(ids);
    expect(permissions.map((event) => event.resolution.decision)).toEqual(["allow", "deny", "allow", "allow"]);
    expect(results.map((result) => result.invocationId)).toEqual([ids[1], ids[2], ids[0], ids[3]]);
    expect(savedResults.map((part) => part.content.includes("only denied"))).toEqual([false, true, false, false]);
    expect(executed).toEqual(new Map([[ids[0], "slow"], [ids[2], "fast"], [ids[3], "last"]]));
    expect(requestParts.some((part) => "invocationId" in part)).toBe(false);
    expect(requestParts.some((part) => "outcome" in part)).toBe(false);
    expect(requestParts.filter((p) => p.type === "toolCall").map((p) => p.id)).toEqual(Array(4).fill("repeat"));
    expect(requestParts.filter((p) => p.type === "toolResult").map((p) => p.toolCallId)).toEqual(Array(4).fill("repeat"));
  });

  it("未知工具、准备失败及中止的调用也有独立回执，不产生虚假审批", async () => {
    const run = await scenario({
      id: "scripted",
      async *chat() {
        yield call("missing", "Unknown");
        yield call("invalid");
        yield call("cancel");
        yield call("never");
      },
    });
    expect(run.results.map((event) => event.outcome)).toEqual(["error", "error", "aborted", "aborted"]);
    expect(run.asks).toHaveLength(0);
    expect(run.permissions).toHaveLength(0);
    expect(run.executed.size).toBe(0);
  });

  it.each([false, true])("模型中途失败时已接收的工具调用仍可配对，子代理 %s", async (child) => {
    const run = await scenario({
      id: "scripted",
      async *chat() {
        yield call("first");
        yield call("second");
        throw new Error("Interrupted response");
      },
    }, child);
    expect(run.results.map((event) => event.outcome)).toEqual(["error", "error"]);
    expect(run.asks).toHaveLength(0);
    expect(run.executed.size).toBe(0);
  });
});

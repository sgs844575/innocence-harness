import { describe, expect, it } from "vitest";
import { convertArrayToReadableStream, MockLanguageModelV3 } from "ai/test";
import { Context } from "@innocenceharness/kernel";
import { PermissionEngine } from "@innocenceharness/harness-permissions";
import type { Delta, Provider } from "@innocenceharness/harness-providers";
import { textMessage, type HarnessEvent, type Message } from "@innocenceharness/harness-session";
import { ToolsPlugin } from "@innocenceharness/harness-tools";
import { runLoop } from "../src";

const call = (path: string, toolName = "Read"): Delta => ({ type: "toolCall", toolName, id: "same", args: { path } });
const visible = (events: HarnessEvent[]) => events.flatMap(event => {
  if (event.type === "token" || event.type === "thinking") return [event.type + ":" + event.text];
  return event.type === "toolCall" ? ["call:" + event.call.args.path] : [];
});

async function run(provider: Provider, { child = false, signal, events = [], observe, stopCommand }: {
  child?: boolean;
  signal?: AbortSignal;
  events?: HarnessEvent[];
  observe?: (event: HarnessEvent) => void;
  stopCommand?: () => void;
} = {}) {
  const kernel = new Context();
  const history: Message[] = [];
  const executed: unknown[] = [];
  const asked: unknown[] = [];
  const permission = new PermissionEngine({ mode: "ask", decider: {
    async ask(request) {
      asked.push(request.args.path);
      return request.args.path === "b" ? "deny" : "allow";
    },
  } });
  try {
    await kernel.plugin(ToolsPlugin);
    kernel.tools.register({
      name: stopCommand ? "Bash" : "Read", description: "Test", readOnly: !stopCommand,
      sideEffect: stopCommand ? "unknown" : "none", parameters: { type: "object" },
      permissionResource: args => ({ action: "read", kind: "file", scope: String(args.path) }),
      async execute({ path }, ctx) {
        executed.push(path);
        if (stopCommand) {
          await new Promise<void>(resolve => {
            ctx.signal.addEventListener("abort", () => resolve(), { once: true });
            queueMicrotask(stopCommand);
          });
          ctx.signal.throwIfAborted();
        }
        return { content: String(path) };
      },
    });
    const result = await runLoop(history, textMessage("user", "Inspect."), {
      provider, tools: kernel.tools, permission, systemPrompt: "", workspaceRoot: "/tmp", signal,
      ...(child && { permissionOrigin: { kind: "subagent", childId: "child" } }),
      onEvent(event) {
        events.push(event);
        observe?.(event);
      },
    });
    const calls = events.filter(event => event.type === "toolCall");
    const results = events.filter(event => event.type === "toolResult");
    expect(new Set(calls.map(event => event.invocationId)).size).toBe(calls.length);
    expect(results.map(event => event.invocationId).sort()).toEqual(calls.map(event => event.invocationId).sort());
    return { events, history, executed, asked, result, calls, results };
  } finally {
    await kernel.fiber.dispose();
  }
}

describe("模型步文字与已核验调用按原次序交付", () => {
  it.each([false, true])("首个调用前实时推送，重号后的片段不越过调用，模型输入和授权顺序不变（子代理 %s）", async child => {
    const events: HarnessEvent[] = [];
    let observed: string[] = [];
    let prompt: Message[] = [];
    let sent = false;
    const outcome = await run({
      id: "test",
      async *chat({ messages }) {
        if (sent) {
          prompt = structuredClone(messages);
          yield { type: "text", text: "End" };
          return;
        }
        sent = true;
        yield { type: "thinking", text: "Before" };
        yield { type: "text", text: "First" };
        yield call("a");
        yield { type: "text", text: "Bet" };
        yield { type: "text", text: "ween" };
        yield { type: "thinking", text: "Reason" };
        yield call("b");
        yield call("c");
        yield { type: "text", text: "After" };
        observed = visible(events);
      },
    }, { child, events });
    expect(observed).toEqual(["thinking:Before", "token:First"]);
    expect(visible(events)).toEqual([
      ...observed, "call:a", "token:Bet", "token:ween", "thinking:Reason", "call:b", "call:c", "token:After", "token:End",
    ]);
    expect(prompt[1]?.parts).toEqual([
      { type: "thinking", text: "Before" }, { type: "text", text: "First" }, call("a"),
      { type: "text", text: "Between" }, { type: "thinking", text: "Reason" }, call("b"), call("c"),
      { type: "text", text: "After" },
    ]);
    expect(JSON.stringify(prompt)).not.toContain("invocationId");
    expect(outcome.asked).toEqual(["a", "b", "c"]);
    expect(outcome.executed).toEqual(["a", "c"]);
    expect(outcome.result.finalText).toBe("End");
  });

  it("原生模型完整调用后的正文和思考在授权之前原位发布", async () => {
    const tool = (path: string) => ({
      type: "tool-call" as const, toolName: "Read", toolCallId: "same", input: JSON.stringify({ path }),
    });
    let sent = false;
    const value = new MockLanguageModelV3({
      provider: "test", modelId: "model",
      async doStream() {
        const final = sent;
        sent = true;
        return { stream: convertArrayToReadableStream([
          { type: "stream-start", warnings: [] },
          ...final ? [] : [tool("a"), { type: "reasoning-start" as const, id: "r" },
            { type: "reasoning-delta" as const, id: "r", delta: "Reason" }, { type: "reasoning-end" as const, id: "r" }],
          { type: "text-start", id: "t" }, { type: "text-delta", id: "t", delta: final ? "End" : "Between" },
          { type: "text-end", id: "t" }, ...final ? [] : [tool("b"), tool("c")],
          { type: "finish", finishReason: { unified: final ? "stop" : "tool-calls", raw: "ok" },
            usage: {
              inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
              outputTokens: { total: 1, text: 1, reasoning: 0 },
            } },
        ]) };
      },
    });
    const provider = {
      id: "test", model: { value, providerId: "test", modelId: "model" },
      async *chat(): AsyncIterable<Delta> { throw new Error("Unexpected fallback"); },
    };
    const { events, executed } = await run(provider);
    expect(visible(events)).toEqual(["call:a", "thinking:Reason", "token:Between", "call:b", "call:c", "token:End"]);
    expect(events.findIndex(event => event.type === "permission"))
      .toBeGreaterThan(events.findIndex(event => event.type === "token"));
    expect(executed).toEqual(["a", "c"]);
  });

  it("响应失败时按原次序交付失败配对与片段，不执行工具", async () => {
    const outcome = await run({
      id: "test",
      async *chat() {
        yield call("a");
        yield { type: "text", text: "First" };
        yield call("b");
        yield { type: "thinking", text: "Last" };
        throw new Error("Interrupted");
      },
    });
    expect(visible(outcome.events)).toEqual(["call:a", "token:First", "call:b", "thinking:Last"]);
    expect(outcome.results.map(event => event.outcome)).toEqual(["error", "error"]);
    expect(outcome.asked).toEqual([]);
    expect(outcome.executed).toEqual([]);
    expect(outcome.events.slice(-2).map(event => event.type)).toEqual(["error", "done"]);
  });

  it("模型仍在输出时中止，未进入调度的调用不广播，已收到的文字只交付一次", async () => {
    const controller = new AbortController();
    const outcome = await run({
      id: "test",
      async *chat() {
        yield { type: "text", text: "Prefix" };
        yield call("a");
        yield { type: "text", text: "First" };
        yield call("b");
        yield { type: "thinking", text: "Last" };
        controller.abort();
      },
    }, { signal: controller.signal });
    expect(visible(outcome.events)).toEqual(["token:Prefix", "token:First", "thinking:Last"]);
    expect(outcome.result.aborted).toBe(true);
    expect(outcome.calls).toEqual([]);
    expect(outcome.asked).toEqual([]);
    expect(outcome.executed).toEqual([]);
  });

  it("工具阶段停止后余下调用均中止，收到的文本仍各自在原位置显示一次", async () => {
    const controller = new AbortController();
    const outcome = await run({
      id: "test",
      async *chat() {
        yield call("a");
        yield { type: "text", text: "First" };
        yield call("b");
        yield { type: "thinking", text: "Last" };
      },
    }, {
      signal: controller.signal,
      observe: event => { if (event.type === "toolCall") controller.abort(); },
    });
    expect(visible(outcome.events)).toEqual(["call:a", "token:First", "call:b", "thinking:Last"]);
    expect(outcome.results.map(event => event.outcome)).toEqual(["aborted", "aborted"]);
    expect(outcome.asked).toEqual([]);
    expect(outcome.executed).toEqual([]);
  });

  it("命令执行期间停止，已发布片段不重复，后续调用未授权、未运行", async () => {
    const controller = new AbortController();
    const outcome = await run({
      id: "test",
      async *chat() {
        yield call("first", "Bash");
        yield { type: "text", text: "First" };
        yield call("next", "Bash");
        yield { type: "thinking", text: "Next" };
      },
    }, { signal: controller.signal, stopCommand: () => controller.abort() });
    expect(outcome.result.aborted).toBe(true);
    expect(outcome.asked).toEqual(["first"]);
    expect(outcome.executed).toEqual(["first"]);
    expect(visible(outcome.events)).toEqual(["call:first", "token:First", "call:next", "thinking:Next"]);
    expect(outcome.results.map(event => event.outcome)).toEqual(["aborted", "aborted"]);
  });
});

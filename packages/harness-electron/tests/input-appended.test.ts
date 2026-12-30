import { describe, expect, it, vi } from "vitest";
import { createMockProvider } from "@innocenceharness/provider-mock";
import { DEFAULT_SETTINGS, HarnessRuntime, staticSpineSuite } from "../src";
import { createTestSession } from "./helpers/testSession";

describe("输入入账回执", () => {
  it("只认原片段与原内容，在入账后逐项确认，回执故障与迟到登记不影响本轮和后续输入", async () => {
    const accepted: string[] = [];
    const refused = vi.fn();
    let late: (() => void) | undefined;
    const session = await createTestSession({
      plugins: [{
        name: "append-input",
        activate(ctx) {
          ctx.registerMessageProcessor({
            name: "add", order: 1,
            async process(message, context) {
              const parts = Array.from({ length: 4 }, () => ({ type: "text" as const, text: "same" }));
              const [keep, copy, edit, remove] = parts;
              context.onInputAppended?.(keep, () => { throw new Error("observer error"); });
              context.onInputAppended?.(keep, async () => { throw new Error("async observer error"); });
              context.onInputAppended?.(keep, () => {
                const stored = context.history?.().at(-1)?.parts.includes(keep);
                accepted.push(`${context.childId ?? "main"}-${stored}`);
              });
              for (const part of [copy, edit, remove]) context.onInputAppended?.(part, refused);
              late = () => context.onInputAppended?.(keep, refused);
              return { ...message, parts: [...message.parts, ...parts] };
            },
          });
          ctx.registerMessageProcessor({
            name: "rewrite", order: 2,
            async process(message) {
              late?.();
              message.parts[2] = { ...message.parts[2] };
              const edit = message.parts[3];
              if (edit.type === "text") edit.text = "changed";
              message.parts.pop();
              return message;
            },
          });
        },
      }],
    });
    try {
      await session.run("first", undefined, { parentInvocationId: "parent" });
      late?.();
      await session.run("second", undefined, {}, { kind: "subagent", childId: "child" });
      late?.();
      expect(accepted).toEqual(["main-true", "child-true"]);
      expect(refused).not.toHaveBeenCalled();
      expect(session.history[0].parts).toHaveLength(4);
    } finally {
      await session.dispose();
    }
  });

  it("处理器抛错或只在下一轮出现相同文字均不确认", async () => {
    const ack = vi.fn();
    let first = true;
    const session = await createTestSession({
      plugins: [{
        name: "fail-processor",
        activate(ctx) {
          ctx.registerMessageProcessor({
            name: "stop", order: 1,
            async process(message, context) {
              if (first) {
                first = false;
                const part = message.parts[0];
                if (part.type === "text") context.onInputAppended?.(part, ack);
                throw new Error("processing stopped");
              }
              return message;
            },
          });
        },
      }],
    });
    try {
      await expect(session.run("same")).rejects.toThrow("processing stopped");
      await session.run("same");
      expect(ack).not.toHaveBeenCalled();
    } finally {
      await session.dispose();
    }
  });

  it("按账本实际接收的片段判断，写入时复制成同文新片段也不确认", async () => {
    const ack = vi.fn();
    const session = await createTestSession({
      plugins: [{
        name: "check-ledger",
        activate(ctx) {
          ctx.registerMessageProcessor({
            name: "append", order: 1,
            async process(message, context) {
              const part = { type: "text" as const, text: "note" };
              context.onInputAppended?.(part, ack);
              return { ...message, parts: [...message.parts, part] };
            },
          });
        },
      }],
    });
    try {
      const append = session.history.push.bind(session.history);
      vi.spyOn(session.history, "push").mockImplementationOnce((entry) => append(structuredClone(entry)));
      await session.run("test");
      expect(session.history[0].parts.at(-1)).toEqual({ type: "text", text: "note" });
      expect(ack).not.toHaveBeenCalled();
    } finally {
      await session.dispose();
    }
  });
});

it("真实子代理继承处理器及中间件，两个回执沿用实际子代理编号，不污染父账本", async () => {
  const observed: (string | undefined)[] = [];
  const children = new Set<string>();
  const session = await createTestSession({
    lifecycle: { emit(event) { children.add(event.childId); } },
    permission: { mode: "full", decider: { ask: async () => "deny" } },
    provider: createMockProvider({ turns: [
      { toolCalls: [{ toolName: "Read", args: {} }] }, { text: "done" },
    ] }),
    plugins: [{
      name: "inherited",
      activate(ctx) {
        ctx.registerTool({
          name: "Read", description: "Read a value.", readOnly: true, sideEffect: "none",
          parameters: { type: "object" },
          permissionResource: () => ({ action: "read", kind: "path", scope: "value" }),
          async execute() { return { content: "result" }; },
        });
        ctx.registerMessageProcessor({
          name: "input", order: 0,
          async process(message, context) {
            const part = { type: "text" as const, text: "note" };
            context.onInputAppended?.(part, () => observed.push(context.childId));
            return { ...message, parts: [...message.parts, part] };
          },
        });
        ctx.registerToolMiddleware({
          name: "result",
          async execute(view, next) {
            const content = (await next()).content + "/note";
            view.onResultAppended?.(content, () => observed.push(view.childId));
            return { content };
          },
        });
      },
    }],
  });
  try {
    await session.spawner.run({ systemPrompt: "Test child.", prompt: "Read.", tools: ["Read"] });
    expect(children.size).toBe(1);
    const [id] = children;
    expect(id).toBeTruthy();
    expect(observed).toEqual([id, id]);
    expect(session.history).toEqual([]);
  } finally {
    await session.dispose();
  }
});

it("工厂的轮次查询限定异步调用与真实会话实例，复用会话不沿用首轮，退出后无上次轮次回退", async () => {
  const lookups: (() => string | undefined)[] = [];
  const observed: (string | undefined)[][] = [];
  const runtime = new HarnessRuntime({
    settings: () => ({ ...DEFAULT_SETTINGS, workspaceRoot: process.cwd() }),
    hooks: {
      onDelta() {}, onThinking() {}, onTool() {}, onCompleted() {}, onError() {},
      askPermission: async () => "deny", log() {},
    },
    pluginsForSession: ({ currentMessageId }) => {
      lookups.push(() => currentMessageId?.());
      observed.push(lookups.map((lookup) => lookup()));
      return [{
        name: "inspect",
        activate(ctx) {
          ctx.registerMessageProcessor({
            name: "observe", order: 1,
            async process(message) {
              await Promise.resolve();
              observed.push(lookups.map((lookup) => lookup()));
              return message;
            },
          });
        },
      }];
    },
    providerFactory: () => createMockProvider({ turns: [{ text: "done" }, { text: "done" }] }),
    sessionSpine: () => staticSpineSuite(),
  });
  try {
    for (const [sessionId, messageId] of [["a", "first"], ["b", "second"], ["a", "third"]]) {
      await runtime.send({ sessionId, messageId, routeId: "main", taskId: "", text: "test" });
      expect(lookups.every((lookup) => lookup() === undefined)).toBe(true);
    }
    expect(observed).toEqual([
      [undefined], ["first"],
      [undefined, undefined], [undefined, "second"],
      ["third", undefined],
    ]);
  } finally {
    await runtime.disposeAll();
  }
});

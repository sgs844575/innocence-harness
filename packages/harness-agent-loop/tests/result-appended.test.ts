import { describe, expect, it, vi } from "vitest";
import { Context } from "@innocenceharness/kernel";
import { PermissionEngine } from "@innocenceharness/harness-permissions";
import { textMessage, type HarnessEvent, type Message } from "@innocenceharness/harness-session";
import { ToolsPlugin, type ToolExecutionMiddleware } from "@innocenceharness/harness-tools";
import { runLoop } from "../src";

function gate() {
  let open!: () => void;
  const ready = new Promise<void>((resolve) => { open = resolve; });
  return { ready, open };
}

interface Scenario {
  history: Message[];
  middleware: ToolExecutionMiddleware[];
  calls: string[];
  onEvent?: (event: HarnessEvent) => void;
  child?: boolean;
  signal?: AbortSignal;
  deadline?: number;
}

async function exercise({ history, middleware, calls, onEvent, child, signal, deadline }: Scenario) {
  const ctx = new Context();
  await ctx.plugin(ToolsPlugin);
  let first = true;
  ctx.tools.register({
    name: "Read", description: "Read a value.", readOnly: true, sideEffect: "none",
    parameters: { type: "object" },
    permissionResource: () => ({ action: "read", kind: "path", scope: "value" }),
    async execute() { return { content: "same" }; },
  });
  for (const layer of middleware) ctx.tools.registerMiddleware(layer);
  try {
    return await runLoop(history, textMessage("user", "test"), {
      provider: {
        id: "scripted",
        async *chat() {
          if (!first) {
            yield { type: "text", text: "done" };
            return;
          }
          first = false;
          for (const name of calls) yield { type: "toolCall", id: "repeat", toolName: "Read", args: { name } };
        },
      },
      tools: ctx.tools,
      permission: new PermissionEngine({ mode: "full", decider: { ask: async () => "deny" } }),
      permissionOrigin: child ? { kind: "subagent", childId: "child" } : { kind: "main" },
      systemPrompt: "", workspaceRoot: "/tmp", onEvent: onEvent ?? (() => {}),
      toolTimeoutMs: deadline, abortGraceMs: 20, signal,
    });
  } finally {
    await ctx.fiber.dispose();
  }
}

describe("工具结果入账回执", () => {
  it.each([false, true])("共享工具乱序、重复调用号和相同文本按实际调用隔离，并保留多层追加（子代理 %s）", async (child) => {
    const history: Message[] = [];
    const committed: string[] = [];
    const completed: string[] = [];
    const ids = new Map<string, string>();
    const late = new Map<string, () => void>();
    const refused = vi.fn();
    const release = gate();
    const calls = ["slow", "rewritten", "fast"];
    await exercise({
      history, child, calls,
      onEvent(event) {
        if (event.type === "toolResult") {
          completed.push(ids.get(event.invocationId!)!);
          if (completed.at(-1) === "fast") release.open();
          late.get(completed.at(-1)!)?.();
        }
      },
      middleware: [
        {
          name: "outer",
          async execute(view, next) {
            const result = await next();
            const name = String(view.args.name);
            late.get(name)?.();
            if (name === "rewritten") return { content: "replacement " + result.content };
            const content = result.content + "/outer";
            view.onResultAppended?.(content, () => committed.push(name + "/outer"));
            return { content };
          },
        },
        {
          name: "inner",
          async execute(view, next) {
            const result = await next();
            const name = String(view.args.name);
            ids.set(view.invocationId, name);
            if (name === "slow") await release.ready;
            const content = result.content + "/inner";
            view.onResultAppended?.(content, () => { throw new Error("observer error"); });
            view.onResultAppended?.(content, async () => { throw new Error("async observer error"); });
            view.onResultAppended?.(content, () => {
              const count = history.at(-1)?.parts.filter((part) => part.type === "toolResult").length;
              committed.push(`${name}/inner/${view.childId ?? "main"}/${count}`);
            });
            late.set(name, () => view.onResultAppended?.(content, refused));
            return { content };
          },
        },
      ],
    });
    for (const register of late.values()) register();
    expect(completed).toEqual(["rewritten", "fast", "slow"]);
    expect(ids.size).toBe(3);
    const who = child ? "child" : "main";
    expect(committed).toEqual([`slow/inner/${who}/3`, "slow/outer", `fast/inner/${who}/3`, "fast/outer"]);
    expect(refused).not.toHaveBeenCalled();
    expect(history.at(-1)?.parts).toEqual([{ type: "text", text: "done" }]);
    expect(JSON.stringify(history)).not.toContain("childId");
    if (child) expect(JSON.stringify(history)).not.toContain("invocationId");
  });

  it.each([
    { parallel: false, same: true, selected: 1 },
    { parallel: false, same: false, selected: 0 },
    { parallel: true, same: true, selected: 0 },
    { parallel: true, same: false, selected: 1 },
  ])("同一调用多次 next 只继承返回的分支（并行 $parallel，同文 $same，选择 $selected）",
    async ({ parallel, same, selected }) => {
      const history: Message[] = [];
      const committed: string[] = [];
      const completed: number[] = [];
      const release = gate();
      let calls = 0;
      await exercise({
        history, calls: ["once"], middleware: [
          {
            name: "append",
            async execute(view, next) {
              const content = (await next()).content + "/tail";
              view.onResultAppended?.(content, () => committed.push("tail"));
              return { content };
            },
          },
          {
            name: "choose",
            async execute(_view, next) {
              const results = parallel ? await Promise.all([next(), next()]) : [await next(), await next()];
              return results[selected];
            },
          },
          {
            name: "per-branch",
            async execute(view, next) {
              const index = calls++;
              const result = await next();
              if (parallel && index === 0) await release.ready;
              const content = result.content + (same ? "/note" : "/note-" + index);
              view.onResultAppended?.(content, () => committed.push("note-" + index));
              completed.push(index);
              if (index === 1) release.open();
              return { content };
            },
          },
        ],
      });
      expect(completed).toEqual(parallel ? [1, 0] : [0, 1]);
      expect(committed).toEqual(["note-" + selected, "tail"]);
      const content = "same/note" + (same ? "" : "-" + selected) + "/tail";
      expect(history[2].parts).toMatchObject([{ type: "toolResult", content }]);
    },
  );

  it.each(["clone", "shared"])("同文分支丧失唯一对象归属时不推断来源（%s）", async (mode) => {
    const lost = vi.fn();
    const shared = { content: "same/note" };
    const history: Message[] = [];
    let calls = 0;
    await exercise({
      history, calls: ["once"], middleware: [
        {
          name: "choose",
          async execute(_view, next) {
            const [first] = await Promise.all([next(), next()]);
            return mode === "clone" ? { ...first } : first;
          },
        },
        {
          name: "observe",
          async execute(view, next) {
            await next();
            calls++;
            view.onResultAppended?.(shared.content, lost);
            return mode === "shared" ? shared : { ...shared };
          },
        },
      ],
    });
    expect(calls).toBe(2);
    expect(history[2].parts).toMatchObject([{ type: "toolResult", content: shared.content }]);
    expect(lost).not.toHaveBeenCalled();
  });

  it("外层提前选回首个结果，另一分支照常结束但不补发回执", async () => {
    const held = gate();
    const saved = vi.fn();
    const late = vi.fn();
    let remaining!: Promise<{ content: string }>;
    let calls = 0;
    try {
      await exercise({
        history: [], calls: ["once"], middleware: [
          {
            name: "choose",
            async execute(_view, next) {
              const selected = next();
              remaining = next();
              return selected;
            },
          },
          {
            name: "observe",
            async execute(view, next) {
              const index = calls++;
              const content = (await next()).content + "/note";
              if (index === 1) {
                view.onResultAppended?.(content, late);
                await held.ready;
              }
              view.onResultAppended?.(content, index ? late : saved);
              return { content };
            },
          },
        ],
      });
      expect(calls).toBe(2);
      expect(saved).toHaveBeenCalledOnce();
    } finally {
      held.open();
    }
    await expect(remaining).resolves.toEqual({ content: "same/note" });
    expect(late).not.toHaveBeenCalled();
  });

  it("中间层丢弃原追加项，外层自行写入同文只确认新项", async () => {
    const lost = vi.fn();
    const saved = vi.fn();
    await exercise({
      history: [], calls: ["one"], middleware: [
        {
          name: "new",
          async execute(view, next) {
            await next();
            view.onResultAppended?.("same/note", saved);
            return { content: "same/note" };
          },
        },
        {
          name: "discard",
          async execute(_view, next) {
            await next();
            return { content: "replacement" };
          },
        },
        {
          name: "old",
          async execute(view, next) {
            const content = (await next()).content + "/note";
            view.onResultAppended?.(content, lost);
            return { content };
          },
        },
      ],
    });
    expect(saved).toHaveBeenCalledOnce();
    expect(lost).not.toHaveBeenCalled();
  });

  it("账本接收时移除结果项不得确认", async () => {
    const history: Message[] = [];
    const append = history.push.bind(history);
    vi.spyOn(history, "push").mockImplementation((entry) =>
      append({ ...entry, parts: entry.parts.filter((part) => part.type !== "toolResult") }),
    );
    const ack = vi.fn();
    await exercise({
      history, calls: ["one"], middleware: [{
        name: "observe",
        async execute(view, next) {
          const result = await next();
          view.onResultAppended?.(result.content, ack);
          return result;
        },
      }],
    });
    expect(ack).not.toHaveBeenCalled();
  });

  it.each(["timeout", "cancel", "throw"])("无有效工具结果时绝不按同文或迟到登记确认（%s）", async (mode) => {
    const history: Message[] = [];
    const stopped = new AbortController();
    const ack = vi.fn();
    const entered = gate();
    const resume = gate();
    let late: (() => void) | undefined;
    vi.useFakeTimers();
    try {
      const pending = exercise({
        history, calls: ["one"], signal: stopped.signal, deadline: 50,
        middleware: [{
          name: "delayed",
          async execute(view, next) {
            const result = await next();
            late = () => view.onResultAppended?.(result.content, ack);
            late();
            entered.open();
            if (mode === "throw") throw new Error(result.content);
            await resume.ready;
            late();
            return result;
          },
        }],
      });
      await entered.ready;
      if (mode === "cancel") stopped.abort();
      if (mode === "timeout") await vi.advanceTimersByTimeAsync(80);
      resume.open();
      await pending;
      late?.();
      expect(ack).not.toHaveBeenCalled();
      expect(history.some((entry) => entry.parts.some((part) => part.type === "toolResult"))).toBe(true);
    } finally {
      resume.open();
      vi.useRealTimers();
    }
  });
});

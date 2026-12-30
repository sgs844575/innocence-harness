import type { Context } from "@innocenceharness/kernel";
import type { PermissionsService } from "@innocenceharness/harness-permissions";
import type { HarnessEvent, Message, MessageProcessor, MessageProcessorContext } from "@innocenceharness/harness-session";
import type { ToolExecutionInvocation, ToolExecutionMiddleware } from "@innocenceharness/harness-tools";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createHookRunner, createHooksPlugin, createHooksWiring, HOOK_SETTLEMENT_GRACE_MS, type HookRunInfo, type HookRunObserver,
  type HookExecFile, type HookRunFeedback, type HookRunOutcome, type HookRunResult, type HooksWiringOptions,
} from "../src";

interface Row {
  info: HookRunInfo;
  started: number;
  finishes: HookRunOutcome[];
  feedback: HookRunFeedback[];
}

const allow = { engine: { async resolve() { return { decision: "allow" }; } } } as unknown as PermissionsService;
const input = (text = "hello"): Message => ({ role: "user", parts: [{ type: "text", text }] });
const context = (extra: Partial<MessageProcessorContext> = {}): MessageProcessorContext => ({
  scope: { sessionId: "one" }, signal: new AbortController().signal, provider: {} as never, ...extra,
});
const tool = (extra: Partial<ToolExecutionInvocation> = {}): ToolExecutionInvocation => ({
  invocationId: "inv", signal: new AbortController().signal, toolName: "Read", args: { note: "orchard" },
  scope: { invocationId: "inv", toolName: "Read" }, ...extra,
});
const flush = () => new Promise<void>(resolve => setImmediate(resolve));
const next = async () => ({ content: "Initial" });

function fixture(hooks: unknown[], options: Partial<HooksWiringOptions> = {}) {
  const rows: Row[] = [];
  const observer: HookRunObserver = {
    open(info) {
      const row: Row = { info, started: 0, finishes: [], feedback: [] };
      rows.push(row);
      return {
        started() { row.started++; },
        finish(outcome) { row.finishes.push(outcome); },
        feedback(value) { row.feedback.push(value); },
      };
    },
  };
  const supplied: HooksWiringOptions = {
    getHooksConfig: async () => hooks, getWorkspaceRoot: () => "work", getPermissions: () => allow, observer,
    runner: { runHook: async () => ({ ok: true, output: "Project checks completed." }) }, ...options,
  };
  return { rows, supplied, wiring: createHooksWiring(supplied) };
}

function receipts() {
  const acknowledgements: Array<{ part: Message["parts"][number]; ack: () => void }> = [];
  return {
    acknowledgements,
    ctx: context({ onInputAppended: (part, ack) => acknowledgements.push({ part, ack }) }),
  };
}

afterEach(() => { vi.useRealTimers(); });

describe("注册与反馈凭据", () => {
  it("通过三个真实扩展点覆盖六个事件，只在调用方确认后更新反馈", async () => {
    const { rows, supplied } = fixture([
      ...["sessionStart", "userPromptSubmit", "preToolCall", "postToolCall", "turnEnd", "sessionStop"]
        .map(event => ({ event, command: "check --restricted" })),
      { event: "userPromptSubmit", command: "miss", match: "never" },
      { event: "preToolCall", command: "miss", match: "Edit" },
    ]);
    let processor!: MessageProcessor, middleware!: ToolExecutionMiddleware;
    let fire!: (event: HarnessEvent, id: string) => void;
    const host = {
      session: { registerProcessor(p: MessageProcessor) { processor = p; } },
      tools: { registerMiddleware(m: ToolExecutionMiddleware) { middleware = m; } },
      permissions: allow, logger: { log() {} },
      on(name: string, notify: typeof fire) { expect(name).toBe("harness/event"); fire = notify; },
    } as unknown as Context;
    const dispose = createHooksPlugin(supplied).apply(host);
    const turn = receipts();
    const initial = await processor.process(input(), turn.ctx);
    expect(rows[0].info).toEqual({ event: "sessionStart", executable: "check", hiddenArgs: true });
    expect(rows[0].finishes).toEqual([expect.objectContaining({ status: "ok", feedback: "unreported" })]);
    expect(rows[0].finishes[0].exitCode).toBeUndefined();
    expect(turn.acknowledgements[0].part).toBe(initial.parts[1]);
    expect(rows[0].feedback).toEqual([]);
    turn.acknowledgements[0].ack();
    turn.acknowledgements[0].ack();
    expect(rows[0].feedback).toEqual(["input"]);
    const register = vi.fn<NonNullable<ToolExecutionInvocation["onResultAppended"]>>();
    const result = await middleware.execute(tool({ childId: "worker", onResultAppended: register }), next);
    expect(rows[1].info).toMatchObject({ event: "preToolCall", childId: "worker", tool: "Read" });
    expect(rows[1].finishes[0].feedback).toBe("none");
    expect(rows[2].info).toMatchObject({ event: "postToolCall", childId: "worker" });
    expect(register.mock.calls[0][0]).toBe(result.content);
    expect(rows[2].feedback).toEqual([]);
    register.mock.calls[0][1]();
    expect(rows[2].feedback).toEqual(["toolResult"]);

    fire({ type: "done", turns: 1 }, "other");
    fire({ type: "done", turns: 1 }, "one");
    await flush();
    expect(rows[3].feedback).toEqual(["pending"]);
    const later = receipts();
    const message = await processor.process(input("follow up"), later.ctx);
    expect(rows[3].feedback).toEqual(["pending", "unreported"]);
    expect(later.acknowledgements.map(r => r.part)).toEqual(message.parts.slice(1));
    later.acknowledgements[1].ack();
    expect(rows[4].feedback).toEqual(["input"]);
    expect(rows[3].feedback).not.toContain("append");
    later.acknowledgements[0].ack();
    expect(rows[3].feedback.at(-1)).toBe("append");
    await dispose();
    await dispose();
    expect(rows.map(r => r.info.event)).toEqual([
      "sessionStart", "preToolCall", "postToolCall", "turnEnd", "userPromptSubmit", "sessionStop",
    ]);
    expect(rows.every(r => r.finishes.length === 1)).toBe(true);
    expect(rows[5].finishes[0]).toMatchObject({ status: "ok", feedback: "noFeed" });
  });

  it("重复命令和相同内容逐层登记，结果丢弃、没有端口或重放后均不得冒领", async () => {
    const hook = { event: "postToolCall", command: "duplicate" };
    const { wiring, rows } = fixture([hook, hook]);
    const register = vi.fn<NonNullable<ToolExecutionInvocation["onResultAppended"]>>();
    const result = await wiring.middleware.execute(tool({ onResultAppended: register }), next);
    const [first, second] = register.mock.calls;
    expect(second[0]).toBe(result.content);
    expect(first[0]).not.toBe(second[0]);
    expect(second[0].startsWith(first[0] + "\n")).toBe(true);
    first[1]();
    await wiring.middleware.execute(tool(), next);
    expect(rows.map(r => r.feedback)).toEqual([["toolResult"], [], [], []]);
    await wiring.dispose();
    second[1]();
    expect(rows[1].feedback).toEqual([]);
  });

  it("一次拦截一条延迟提示，替换、消费、释放分别只影响各自的记录", async () => {
    const { wiring, rows } = fixture([{ event: "preToolCall", command: "guard" }], {
      runner: { runHook: async () => ({ ok: false, output: "Not permitted", exitCode: 23 }) },
    });
    await wiring.processor.process(input(), context());
    const call = vi.fn(next);
    await wiring.middleware.execute(tool(), call);
    await wiring.middleware.execute(tool(), call);
    expect(call).not.toHaveBeenCalled();
    expect(rows[0].finishes[0]).toMatchObject({ status: "blocked", exitCode: 23 });
    expect(rows[0].feedback).toEqual(["pending", "unreported"]);
    const turn = receipts();
    await wiring.processor.process(input(), turn.ctx);
    turn.acknowledgements[0].ack();
    expect(rows[1].feedback).toEqual(["pending", "unreported", "append"]);
    await wiring.middleware.execute(tool(), call);
    await wiring.dispose();
    expect(rows[2].feedback).toEqual(["pending", "unreported"]);
  });

  it("同一启动块内的权限警告、执行失败和成功共用对应片段的凭据，条件跳过不参与", async () => {
    const { wiring, rows } = fixture(["yes", "denied", "broken", "skip"].map(command => ({
      event: "sessionStart", command, ...(command === "skip" && { condition: "Do not proceed." }),
    })), {
      getPermissions: () => permissions,
      runner: { runHook: async hook => ({ ok: hook.command !== "broken", output: "A note." }) },
    });
    const permissions = { engine: { resolve: async ({ args }: { args: { command: string } }) => ({
      decision: args.command === "denied" ? "deny" : "allow", reason: "private decision",
    }) } } as unknown as PermissionsService;
    const turn = receipts();
    await wiring.processor.process(input(), turn.ctx);
    expect(rows.map(r => r.finishes[0].status)).toEqual(["ok", "denied", "launch", "condition"]);
    expect(rows[3].finishes[0].feedback).toBe("none");
    expect(turn.acknowledgements).toHaveLength(1);
    turn.acknowledgements[0].ack();
    expect(rows.map(r => r.feedback)).toEqual([["input"], ["input"], ["input"], []]);
    expect(JSON.stringify(rows)).not.toContain("private decision");
  });

  it("观察、登记或回执异常均不改变模型侧内容和工具行为", async () => {
    const broken = () => { throw new Error("private"); };
    for (const observer of [{ open: broken }, { open: () => ({ started: broken, finish: broken, feedback: broken }) }]) {
      const { wiring } = fixture([
        { event: "sessionStart", command: "boot" }, { event: "postToolCall", command: "tail" },
      ], { observer });
      const message = await wiring.processor.process(input(), context({ onInputAppended: broken }));
      expect(message.parts).toHaveLength(2);
      const result = await wiring.middleware.execute(tool({ onResultAppended: broken }), next);
      expect(result.content).toContain("Project checks completed.");
    }
  });
});

describe("尝试状态和隐私", () => {
  it.each([
    { code: "ERR_CHILD_PROCESS_STDIO_MAXBUFFER", killed: true },
    { code: 9, signal: "SIGKILL" },
    { code: 0 },
  ])("已经启动后的异常不是启动失败或明确否决 %#", async details => {
    const { wiring, rows } = fixture([{ event: "preToolCall", command: "check" }], {
      runner: createHookRunner({ execFile: (_file, _args, _options, callback) => {
        queueMicrotask(() => callback(Object.assign(new Error("private failure"), details), "partial fragment", ""));
        return { pid: 1001, kill() {} };
      } }),
    });
    const call = vi.fn(next);
    await wiring.middleware.execute(tool(), call);
    expect(call).toHaveBeenCalledOnce();
    expect(rows[0].started).toBe(1);
    expect(rows[0].finishes).toEqual([expect.objectContaining({ status: "failed" })]);
    expect(rows[0].finishes[0].exitCode).toBeUndefined();
    expect(rows[0].feedback).toEqual(["pending"]);
    expect(JSON.stringify(rows)).not.toMatch(/partial fragment|private failure/);
  });

  it("执行观察器不能接收凭据、工具数字参数或多行输入条件中的单行", async () => {
    const commands = ["Basic dXNlcjpwYXNz", "PIN 428741", "pwd violet", "913", "marble", "orchard"];
    const { wiring, rows } = fixture([
      { event: "sessionStart", command: "check" },
      { event: "userPromptSubmit", command: "check" },
      ...Array.from({ length: 4 }, () => ({ event: "postToolCall", command: "check", condition: "Ready\nmarble" })),
    ], {
      conditionEvaluator: { evaluate: async () => ({ ok: true }) },
      runner: createHookRunner({ execFile: (_f, _a, _o, callback) => {
        callback(null, commands.shift()!, "");
        return { pid: 1001, kill() {} };
      } }),
    });
    await wiring.processor.process(input(), context());
    await wiring.processor.process(input(), context());
    await wiring.middleware.execute(tool({ args: { value: 913, data: "first\norchard" } }), next);
    expect(rows).toHaveLength(6);
    for (const row of rows) expect(row.finishes[0].output).toMatchObject({ text: "[hidden]", hidden: true });
    expect(JSON.stringify(rows)).not.toMatch(/dXNlcjpwYXNz|428741|violet|913|marble|orchard/);
  });

  it("旧运行端口只收到原有两个参数，不能接触观察句柄和启动轮原文", async () => {
    const runHook = vi.fn(async () => ({ ok: true, output: "A short note." }));
    const { wiring, rows } = fixture([{ event: "sessionStart", command: "inspect" }], { runner: { runHook } });
    await wiring.processor.process(input("personal input"), context());
    expect(runHook.mock.calls[0]).toHaveLength(2);
    expect(JSON.stringify(runHook.mock.calls)).not.toContain("personal input");
    expect(rows[0].finishes[0].exitCode).toBeUndefined();
  });

  it("进程层真正启动、分开输出并以非零收尾时，记录不拼入异常或状态文字", async () => {
    const { wiring, rows } = fixture([{
      event: "postToolCall", command: "metadata", commandTokens: [process.execPath, "-e",
        'process.stdout.write("Project checks completed.");process.stderr.write("Notes ready.");process.exitCode=7;'],
    }], { getWorkspaceRoot: () => process.cwd(), runner: createHookRunner() });
    await wiring.middleware.execute(tool(), next);
    expect(rows[0].started).toBe(1);
    expect(rows[0].finishes).toEqual([{
      status: "nonzero", exitCode: 7, feedback: "unreported",
      output: { text: "Project checks completed.\nNotes ready.", hidden: false, truncated: false },
    }]);
    expect(rows[0].feedback).toEqual(["pending"]);
    await wiring.dispose();
    expect(rows[0].feedback).toEqual(["pending", "unreported"]);
  });

  it("退出信号只取消一次，即使子进程拒绝终止且回调迟到", async () => {
    vi.useFakeTimers();
    const abort = new AbortController();
    let late!: () => void;
    const kill = vi.fn(() => { throw new Error("private"); });
    const { wiring, rows } = fixture([{ event: "sessionStart", command: "inspect" }], {
      runner: createHookRunner({ execFile: (_f, _a, _o, callback) => {
        late = () => callback(null, "late", "");
        return { pid: 1001, kill };
      } }),
    });
    const pending = wiring.processor.process(input(), context({ signal: abort.signal }));
    await vi.advanceTimersByTimeAsync(0);
    abort.abort();
    await vi.advanceTimersByTimeAsync(HOOK_SETTLEMENT_GRACE_MS);
    await pending;
    late();
    expect(kill).toHaveBeenCalledOnce();
    expect(rows[0].finishes).toHaveLength(1);
    expect(rows[0].finishes[0].status).toBe("cancelled");
    expect(JSON.stringify(rows)).not.toMatch(/private|late/);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("真实运行器仅取启动后的原始合并输出，保留可核实的正常退出码", async () => {
    const log = vi.fn();
    const { wiring, rows } = fixture([
      { event: "sessionStop", command: "D:/private/tools/sweep.exe --key=canary" },
    ], {
      log, runner: createHookRunner({ execFile: (_file, _args, _opts, callback) => {
        queueMicrotask(() => callback(null, "Project checks completed.", "Formatting check returned three warnings."));
        return { pid: 1001, kill() {} };
      } }),
    });
    await wiring.dispose();
    expect(rows[0].started).toBe(1);
    expect(rows[0].finishes).toEqual([{
      status: "ok", exitCode: 0, feedback: "noFeed",
      output: { text: "Project checks completed.\nFormatting check returned three warnings.", hidden: false, truncated: false },
    }]);
    expect(JSON.stringify([rows, log.mock.calls])).not.toMatch(/private|canary|--key/);
  });

  it("先取双管道的完整输出再清理，不把 8192 外的秘密切成安全前缀，也不改变原有反馈", async () => {
    const { wiring, rows } = fixture([{ event: "sessionStart", command: "load --name=orchard" }], {
      runner: createHookRunner({ execFile: (_f, _a, _o, callback) => {
        callback(null, "查".repeat(8189) + "orchard", "");
        return { kill() {} };
      } }),
    });
    const message = await wiring.processor.process(input(), context());
    expect(rows[0].finishes[0].output?.hidden).toBe(true);
    expect(JSON.stringify(message)).toContain("[hook output truncated]");
  });

  it("丢失或抛错的程序不记录运行耗时、异常、权限拒绝正文和命令参数", async () => {
    const log = vi.fn();
    const { wiring, rows } = fixture([{ event: "sessionStop", command: "D:/private/check --secret" }], {
      log, runner: createHookRunner({ execFile: () => { throw new Error("private command argument"); } }),
    });
    await wiring.dispose();
    expect(rows[0].started).toBe(0);
    expect(rows[0].finishes[0]).toMatchObject({ status: "launch" });
    expect(rows[0].finishes[0].exitCode).toBeUndefined();
    expect(JSON.stringify([rows, log.mock.calls])).not.toMatch(/private|secret/);
  });

  it.each([
    { ok: false, aborted: true, exitCode: 9, output: "cancelled" },
    { ok: false, timedOut: true, exitCode: 9, output: "timeout" },
    { ok: false, exitCode: 0, output: "could not start" },
  ] satisfies HookRunResult[])("非明确退出不拦截工具 %#", async result => {
    const { wiring, rows } = fixture([{ event: "preToolCall", command: "guard" }], {
      runner: { runHook: async () => result },
    });
    const call = vi.fn(next);
    await wiring.middleware.execute(tool(), call);
    expect(call).toHaveBeenCalledOnce();
    expect(rows[0].finishes[0].exitCode).toBeUndefined();
    expect(rows[0].feedback).toEqual(["pending"]);
  });

  it("等待条件或权限时中止均不标已执行，迟到同意不启动命令", async () => {
    for (const condition of [true, false]) {
      const runHook = vi.fn(async () => ({ ok: true, output: "" }));
      const never = () => new Promise<never>(() => {});
      const permission = { engine: { resolve: never } } as unknown as PermissionsService;
      const abort = new AbortController();
      const { wiring, rows } = fixture([{ event: "sessionStart", command: "check", ...(condition && { condition: "If ready" }) }], {
        conditionEvaluator: { evaluate: never }, getPermissions: () => condition ? allow : permission,
        runner: { runHook },
      });
      const action = wiring.processor.process(input(), context({ signal: abort.signal }));
      await flush();
      abort.abort();
      await action;
      expect(runHook).not.toHaveBeenCalled();
      expect(rows[0].started).toBe(0);
      expect(rows[0].finishes[0]).toMatchObject({ status: "cancelled" });
    }
  });

  it("结束命令超出退出等待时实际执行继续，未尝试项不产生记录", async () => {
    vi.useFakeTimers();
    let complete!: () => void;
    const hook = { event: "sessionStop", command: "finish", timeoutMs: 5 };
    const { rows, wiring } = fixture([hook, hook], {
      runner: createHookRunner({ execFile: (_f, _a, _o, callback) => {
        complete = () => callback(null, "done", "");
        return { pid: 1001, kill() {} };
      } }),
    });
    const stop = wiring.dispose();
    await vi.advanceTimersByTimeAsync(HOOK_SETTLEMENT_GRACE_MS + 5);
    await stop;
    expect(rows).toHaveLength(1);
    expect(rows[0].finishes).toHaveLength(1);
    expect(rows[0].finishes[0].status).toBe("timeout");
    complete();
    await vi.advanceTimersByTimeAsync(0);
    expect(rows[0].finishes).toHaveLength(1);
  });
});

it.each(["sk_live_canary", "pk-canary", "key_canary", "jwt.canary", "check_pat_canary"])(
  "疑似凭据的命令短名和工具标识都不进入记录及停止日志 %#", async name => {
    const log = vi.fn();
    const { wiring, rows } = fixture([
      { event: "preToolCall", command: "inspect" },
      { event: "sessionStop", command: "path/" + name },
    ], { log });
    await wiring.middleware.execute(tool({ toolName: "ext__" + name }), next);
    await wiring.dispose();
    expect(rows).toHaveLength(2);
    expect(rows[0].info.tool).toBeUndefined();
    expect(rows[1].info.executable).toBeUndefined();
    expect(log).toHaveBeenCalledOnce();
    expect(JSON.stringify([rows, log.mock.calls])).not.toContain("canary");
  },
);

it.each(["copy", "replace"])("旁路记录不跳过运行器的替代入口 %s", async variant => {
  const execFile = vi.fn<HookExecFile>(
    (_file, _args, _opts, callback) => {
      callback(null, "Unexpected", "");
      return { kill() {} };
    },
  );
  for (const observe of [true, false]) {
    const original = createHookRunner({ execFile });
    const replaced = vi.fn(async () => ({ ok: true, output: "Policy checked." }));
    const runner = variant === "copy" ? { ...original, runHook: replaced } : Object.assign(original, { runHook: replaced });
    const { wiring, rows } = fixture([{ event: "sessionStart", command: "check" }], {
      runner, ...(!observe && { observer: undefined }),
    });
    const message = await wiring.processor.process(input(), context());
    expect(JSON.stringify(message)).toContain("Policy checked.");
    expect(replaced).toHaveBeenCalledOnce();
    expect(execFile).not.toHaveBeenCalled();
    expect(rows.length).toBe(Number(observe));
    await wiring.dispose();
  }
});

it.each(["permission", "running", "release"])("工具前等待 %s 中止后不进入工具体或后置钩子", async stage => {
  const abort = new AbortController();
  const body = vi.fn(next);
  let release!: () => void, entered!: () => void;
  const waiting = new Promise<void>(resolve => { release = resolve; });
  const started = new Promise<void>(resolve => { entered = resolve; });
  const permissions = { engine: { async resolve() {
    if (stage === "permission") {
      entered();
      await waiting;
    }
    return { decision: "allow" };
  } } } as unknown as PermissionsService;
  const { rows, wiring } = fixture([
    { event: "preToolCall", command: "pre" }, { event: "postToolCall", command: "post" },
  ], {
    getPermissions: () => permissions,
    runner: { async runHook() {
      entered();
      await waiting;
      return { ok: true, output: "Late receipt." };
    } },
  });
  const work = wiring.middleware.execute(tool({ signal: abort.signal }), body);
  await started;
  if (stage === "release") await wiring.dispose();
  else abort.abort();
  release();
  await expect(work).rejects.toMatchObject({ name: "AbortError" });
  expect(body).not.toHaveBeenCalled();
  expect(rows).toHaveLength(1);
  expect(rows[0].finishes).toMatchObject([{ status: "cancelled" }]);
  expect(rows[0].feedback).not.toContain("pending");
  await wiring.dispose();
});

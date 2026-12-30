import { getEventListeners } from "node:events";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { setImmediate } from "node:timers/promises";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_SETTINGS, HarnessRuntime, staticSpineSuite, type RuntimeOptions, type RuntimeSendRequest } from "../src";

let root: string;
const file = () => path.join(root, "session.jsonl");
const send = (runtime: HarnessRuntime, messageId: string, extra: Partial<RuntimeSendRequest> = {}) =>
  runtime.send({ sessionId: "session", taskId: "", routeId: "main", messageId, text: messageId, ...extra });
const listeners = (source: AbortController) => getEventListeners(source.signal, "abort").length;

function gate() {
  let open!: () => void;
  const pending = new Promise<void>((resolve) => { open = resolve; });
  return { open, pending };
}

function fixture(extra: Partial<RuntimeOptions> = {}) {
  const entered = gate();
  const release = gate();
  const calls: string[] = [];
  const signals: AbortSignal[] = [];
  const completed: [string, boolean][] = [];
  const errors: string[] = [];
  const runtime = new HarnessRuntime({
    settings: () => ({ ...DEFAULT_SETTINGS, workspaceRoot: root }),
    persistDir: root,
    pluginsForSession: () => [],
    sessionSpine: staticSpineSuite,
    providerFactory: () => ({
      id: "fixture",
      async *chat({ messages, signal }) {
        const part = messages.at(-1)!.parts[0]!;
        calls.push(part.type === "text" ? part.text : "");
        signals.push(signal!);
        if (calls.length === 1) {
          entered.open();
          await release.pending;
        }
        yield { type: "text", text: "reply" };
      },
    }),
    hooks: {
      onCompleted: (_, id, completion) => completed.push([id, completion.aborted]),
      onError: (_, id) => errors.push(id),
      onDelta() {}, onTool() {}, onThinking() {}, log() {},
      askPermission: async () => "deny",
    },
    ...extra,
  });
  return { runtime, entered, release, calls, signals, completed, errors };
}

beforeEach(async () => { root = await fs.mkdtemp(path.join(os.tmpdir(), "send-cancel-")); });
afterEach(async () => { await fs.rm(root, { recursive: true, force: true }); });

describe("按请求取消回合", () => {
  it.each(["signal", "stop"])("手动运行已进入处理器后 %s 取消只发送一次中止回执", async (via) => {
    const processing = gate();
    const resume = gate();
    const { runtime, calls, completed, errors, release } = fixture({
      agentFactory: async (_context, create) => {
        const session = await create();
        vi.spyOn(session, "run").mockImplementationOnce(async (_text, signal) => {
          processing.open();
          await resume.pending;
          signal!.throwIfAborted();
          throw new Error("expected abort");
        });
        return session;
      },
    });
    const onTurnStart = vi.fn();
    const source = new AbortController();
    try {
      const run = send(runtime, "manual", { onTurnStart, signal: source.signal });
      await processing.pending;
      if (via === "signal") source.abort();
      else runtime.stop("session");
      resume.open();
      await run;
      expect(onTurnStart).toHaveBeenCalledOnce();
      expect(completed).toEqual([["manual", true]]);
      expect(errors).toEqual([]);
      expect(calls).toEqual([]);
    } finally {
      resume.open();
      release.open();
      await runtime.disposeAll();
    }
  });

  it("排队时不创建手动任务占位，出队后先确认目标再发出开始事件", async () => {
    const { runtime, entered, release, calls, errors } = fixture();
    const observed: string[] = [];
    try {
      const foreground = send(runtime, "foreground");
      await entered.pending;
      const rejected = send(runtime, "rejected", {
        beforePrompt() { throw new Error("target changed"); },
        onTurnStart: () => observed.push("rejected"),
      });
      const control = new AbortController();
      const cancelled = send(runtime, "cancelled", {
        signal: control.signal, beforePrompt: () => observed.push("bad"), onTurnStart: () => observed.push("bad"),
      });
      const accepted = send(runtime, "accepted", {
        beforePrompt: () => observed.push("checked"),
        onTurnStart: () => observed.push("start:" + calls.length),
      });
      control.abort();
      expect(observed).toEqual([]);
      release.open();
      await Promise.all([foreground, rejected, cancelled, accepted]);
      expect(observed).toEqual(["checked", "start:1"]);
      expect(calls).toEqual(["foreground", "accepted"]);
      expect(errors).toEqual(["rejected"]);
      expect(await fs.readFile(file(), "utf8")).not.toMatch(/cancelled|rejected/);
    } finally {
      release.open();
      await runtime.disposeAll();
    }
  });

  it("要求镜像到会话的手动任务在提示写入失败时不得启动", async () => {
    const { runtime, release, calls, errors } = fixture({ transcriptFileFor: vi.fn(() => root).mockReturnValueOnce(file()) });
    const beforePrompt = vi.fn();
    const onTurnStart = vi.fn();
    release.open();
    try {
      await send(runtime, "manual", { onTurnStart, beforePrompt });
      expect(beforePrompt).toHaveBeenCalledOnce();
      expect(onTurnStart).not.toHaveBeenCalled();
      expect(calls).toEqual([]);
      expect(errors).toEqual(["manual"]);
    } finally {
      await runtime.disposeAll();
    }
  });

  it("启动前已取消不触发回调、会话构建或历史写入", async () => {
    const build = vi.fn(() => []);
    const { runtime, calls, release, completed, errors } = fixture({ pluginsForSession: build });
    const source = new AbortController();
    const onDisposition = vi.fn();
    source.abort();
    release.open();
    try {
      await send(runtime, "cancelled", { signal: source.signal, onDisposition });
      expect(onDisposition).not.toHaveBeenCalled();
      expect(build).not.toHaveBeenCalled();
      expect([calls, completed, errors]).toEqual([[], [], []]);
      expect(listeners(source)).toBe(0);
      expect(await fs.readdir(root)).toEqual([]);
    } finally {
      await runtime.disposeAll();
    }
  });

  it.each(["queue", "steer"] as const)("取消 %s 模式请求立即离队，保持前台和相邻任务顺序", async (interactionMode) => {
    const { runtime, entered, release, signals, calls, completed, errors } = fixture();
    const source = new AbortController();
    const neighbor = new AbortController();
    const dispositions: string[] = [];
    const settled = vi.fn();
    const foreground = send(runtime, "foreground");
    await entered.pending;
    const cancelled = send(runtime, "cancelled", {
      signal: source.signal, interactionMode, onDisposition: (d) => dispositions.push(d),
    }).then(settled);
    const other = send(runtime, "other", { signal: neighbor.signal });
    const last = send(runtime, "last");
    try {
      source.abort();
      await setImmediate();
      expect(settled).toHaveBeenCalledOnce();
      expect(dispositions).toEqual(["queued"]);
      expect(signals[0]!.aborted).toBe(false);
      expect(runtime.hasRunningRoutes()).toBe(true);
      expect(listeners(source)).toBe(0);
      release.open();
      await Promise.all([foreground, cancelled, other, last]);
      expect(settled).toHaveBeenCalledOnce();
      expect(calls).toEqual(["foreground", "other", "last"]);
      expect(completed).toEqual([["foreground", false], ["other", false], ["last", false]]);
      expect(errors).toEqual([]);
      expect(await fs.readFile(file(), "utf8")).not.toContain("cancelled");
      expect(listeners(neighbor)).toBe(0);
    } finally {
      release.open();
      await runtime.disposeAll();
    }
  });

  it("排队回调内取消时监听已生效，出队前还会复查取消状态", async () => {
    const { runtime, entered, release, calls, completed, errors } = fixture();
    const first = new AbortController();
    const second = new AbortController();
    const foreground = send(runtime, "foreground");
    await entered.pending;
    // 模拟另一位监听者先消费了事件，运行时仍需以出队时的状态为准。
    second.signal.addEventListener("abort", (e) => e.stopImmediatePropagation(), { once: true });
    const a = send(runtime, "cancelled-a", { signal: first.signal, onDisposition: () => first.abort() });
    const b = send(runtime, "cancelled-b", { signal: second.signal });
    const last = send(runtime, "last");
    second.abort();
    release.open();
    try {
      await Promise.all([foreground, a, b, last]);
      expect(calls).toEqual(["foreground", "last"]);
      expect(completed).toEqual([["foreground", false], ["last", false]]);
      expect(errors).toEqual([]);
      expect(listeners(second)).toBe(0);
    } finally {
      await runtime.disposeAll();
    }
  });

  it.each(["build", "origin"])("%s 期间普通停止，受控请求不计次、不写提示、不调用模型", async (stage) => {
    const ready = gate();
    const proceed = gate();
    const wait = async () => { ready.open(); await proceed.pending; };
    const { runtime, release, calls, completed, errors } = fixture({
      pluginsForSession: async () => { if (stage === "build") await wait(); return []; },
      permissionOriginFor: async () => { if (stage === "origin") await wait(); return undefined; },
    });
    const source = new AbortController();
    const beforePrompt = vi.fn();
    const onStoppedBeforePrompt = vi.fn();
    const first = send(runtime, "automation_cancelled", { signal: source.signal, beforePrompt, onStoppedBeforePrompt });
    await ready.pending;
    runtime.stop("session");
    try {
      await first;
      expect(beforePrompt).not.toHaveBeenCalled();
      expect(onStoppedBeforePrompt).toHaveBeenCalledOnce();
      expect(listeners(source)).toBe(0);
      expect(source.signal.aborted).toBe(false);
      expect(calls).toEqual([]);
      expect(completed).toEqual([]);
      expect(errors).toEqual([]);
      expect(await fs.readFile(file(), "utf8").catch(() => "")).not.toContain("automation_cancelled");
    } finally {
      proceed.open();
      release.open();
      await runtime.disposeAll();
    }
  });

  it.each(["build", "origin"])("%s 期间取消不写入提示，下一请求仍可执行", async (stage) => {
    const ready = gate();
    const proceed = gate();
    const wait = async () => { ready.open(); await proceed.pending; };
    const { runtime, release, calls, completed, errors } = fixture({
      pluginsForSession: async () => { if (stage === "build") await wait(); return []; },
      permissionOriginFor: async () => { if (stage === "origin") await wait(); return undefined; },
    });
    const source = new AbortController();
    const settled = vi.fn();
    const first = send(runtime, "cancelled", { signal: source.signal }).then(settled);
    await ready.pending;
    const other = send(runtime, "next");
    source.abort();
    await setImmediate();
    const beforeRelease = { settled: settled.mock.calls.length, listeners: listeners(source) };
    proceed.open();
    release.open();
    try {
      await Promise.all([first, other]);
      expect(beforeRelease).toEqual({ settled: 1, listeners: 0 });
      expect(calls).toEqual(["next"]);
      expect(completed).toEqual([["next", false]]);
      expect(errors).toEqual([]);
      expect(await fs.readFile(file(), "utf8")).not.toContain("cancelled");
      expect(listeners(source)).toBe(0);
    } finally {
      await runtime.disposeAll();
    }
  });

  it("创建目录期间取消，尚未运行的提示不写入转录", async () => {
    const ready = gate();
    const proceed = gate();
    const { runtime, release, calls, completed, errors } = fixture();
    const source = new AbortController();
    release.open();
    const mkdir = fs.mkdir;
    const spy = vi.spyOn(fs, "mkdir").mockImplementationOnce(async (...args: Parameters<typeof fs.mkdir>) => {
      ready.open();
      await proceed.pending;
      return mkdir(...args);
    });
    try {
      const pending = send(runtime, "cancelled", { signal: source.signal });
      await ready.pending;
      const next = send(runtime, "next");
      source.abort();
      proceed.open();
      await Promise.all([pending, next]);
      expect(await fs.readFile(file(), "utf8")).not.toContain("cancelled");
      expect(calls).toEqual(["next"]);
      expect(completed).toEqual([["next", false]]);
      expect(errors).toEqual([]);
      expect(listeners(source)).toBe(0);
    } finally {
      proceed.open();
      spy.mockRestore();
      await runtime.disposeAll();
    }
  });

  it("终稿落盘期间取消，保留实际执行历史并通知宿主取消", async () => {
    const ready = gate();
    const proceed = gate();
    const { runtime, release, completed, errors } = fixture();
    const source = new AbortController();
    release.open();
    const append = fs.appendFile;
    const spy = vi.spyOn(fs, "appendFile").mockImplementation(async (...args: Parameters<typeof fs.appendFile>) => {
      if (args[0] === file() && JSON.parse(String(args[1])).completion) {
        ready.open();
        await proceed.pending;
      }
      return append(...args);
    });
    try {
      const pending = send(runtime, "scheduled", { signal: source.signal });
      await ready.pending;
      source.abort();
      proceed.open();
      await pending;
      expect(await fs.readFile(file(), "utf8")).toContain("reply");
      expect(completed).toEqual([["scheduled", true]]);
      expect(errors).toEqual([]);
      expect(listeners(source)).toBe(0);
    } finally {
      proceed.open();
      spy.mockRestore();
      await runtime.disposeAll();
    }
  });

  it("运行中只中止指定回合，用户引导不并入可单独取消的任务", async () => {
    const { runtime, entered, release, signals, calls, completed, errors } = fixture();
    const source = new AbortController();
    const scheduled = send(runtime, "scheduled", { signal: source.signal });
    const dispositions: string[] = [];
    const next = send(runtime, "next", { interactionMode: "steer", onDisposition: (d) => dispositions.push(d) });
    await entered.pending;
    source.abort();
    release.open();
    try {
      await Promise.all([scheduled, next]);
      expect(dispositions).toEqual(["queued", "started"]);
      expect(signals.map((s) => s.aborted)).toEqual([true, false]);
      expect(calls).toEqual(["scheduled", "next"]);
      expect(completed).toEqual([["scheduled", true], ["next", false]]);
      expect(errors).toEqual([]);
      expect(listeners(source)).toBe(0);
    } finally {
      await runtime.disposeAll();
    }
  });

  it("释放路由时移除监听并按已有契约结清未取消的队列", async () => {
    const { runtime, entered, release, errors, calls } = fixture();
    const source = new AbortController();
    const foreground = send(runtime, "foreground");
    await entered.pending;
    const queued = send(runtime, "queued", { signal: source.signal });
    try {
      expect(listeners(source)).toBe(1);
      const closing = runtime.dispose("session", "main");
      release.open();
      await Promise.all([closing, queued, foreground]);
      expect(listeners(source)).toBe(0);
      expect(errors).toEqual(["queued"]);
      expect(calls).toEqual(["foreground"]);
    } finally {
      release.open();
      await runtime.disposeAll();
    }
  });
});

it.each(["stop", "source"])("构建中的授权提问能观察本轮 %s 中止，后续普通调用不复用旧信号", async via => {
  const building = gate();
  const resume = gate();
  const seen: Parameters<RuntimeOptions["pluginsForSession"]>[0][] = [];
  const { runtime, release, calls } = fixture({
    pluginsForSession: async context => {
      seen.push(context);
      building.open();
      await resume.pending;
      return [];
    },
  });
  const origin = { kind: "background" as const, routeId: "main" };
  const source = new AbortController();
  try {
    const pending = send(runtime, "opening", { origin, ...(via === "source" && { signal: source.signal }) });
    await building.pending;
    const context = seen[0]!;
    expect(context.messageId).toBe("opening");
    expect(context.origin).toEqual(origin);
    expect(context.buildSignal?.aborted).toBe(false);
    if (via === "stop") runtime.stop("session");
    else source.abort();
    expect(context.buildSignal?.aborted).toBe(true);
    resume.open();
    release.open();
    await pending;
    await send(runtime, "next");
    expect(calls).toEqual(["next"]);
  } finally {
    resume.open();
    release.open();
    await runtime.disposeAll();
  }
});

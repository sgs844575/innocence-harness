import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { messageText } from "@innocenceharness/harness-session";
import {
  DEFAULT_SETTINGS, HarnessRuntime, decodeTranscript, encodeTurnV2, staticSpineSuite,
  type RuntimeOptions, type RuntimeSendRequest,
} from "../src";

type Port = NonNullable<RuntimeSendRequest["pendingInput"]>;
type Target = Parameters<Port["claim"]>[0];
let root: string;
let runtime: HarnessRuntime;
const file = () => path.join(root, "session.jsonl");
const raw = () => fs.readFile(file(), "utf8");
const transcript = async () => decodeTranscript(await raw()).history.map(messageText);

function send(messageId: string, changes: Partial<RuntimeSendRequest> = {}) {
  return runtime.send({ sessionId: "session", messageId, text: messageId, routeId: "main", taskId: "", ...changes });
}

const steer = (messageId: string, pendingInput?: Port) => send(messageId, { interactionMode: "steer", pendingInput });

function fixture(options: Partial<RuntimeOptions> = {}) {
  const requests: string[][] = [];
  const completed: string[] = [];
  const outcomes: [string, boolean, string][] = [];
  const errors: [string, string][] = [];
  const log = vi.fn();
  const events: string[] = [];
  runtime = new HarnessRuntime({
    settings: () => ({ ...DEFAULT_SETTINGS, workspaceRoot: "initial" }),
    workspaceRootFor: () => root,
    sessionSpine: staticSpineSuite, pluginsForSession: () => [],
    persistDir: root,
    providerFactory: () => ({
      id: "fixture",
      async *chat({ messages }) {
        requests.push(messages.map(messageText));
        events.push("chat");
        yield { type: "text", text: "answer" };
      },
    }),
    hooks: {
      onCompleted: (_, id, completion) => {
        completed.push(id);
        outcomes.push([id, completion.aborted, completion.finishReason]);
      },
      onError: (_, id, error) => errors.push([id, error]),
      onDelta() {}, onTool() {}, onThinking() {}, log, askPermission: async () => "deny",
    },
    ...options,
  });
  return { requests, completed, outcomes, errors, log, events };
}

function port(overrides: Partial<Port> = {}) {
  return {
    claim: vi.fn<Port["claim"]>(overrides.claim ?? (async () => true)),
    ...(overrides.current && { current: overrides.current }),
    stored: vi.fn<Port["stored"]>(overrides.stored ?? (async () => {})),
  };
}

beforeEach(async () => { root = await fs.mkdtemp(path.join(os.tmpdir(), "pending-input-")); });
afterEach(async () => {
  vi.restoreAllMocks();
  await runtime?.disposeAll();
  await fs.rm(root, { recursive: true, force: true });
});

describe("已认领消息的最后写入边界", () => {
  function expireBeforeAppend() {
    let active = true;
    let claimed = false;
    const open = fs.open;
    vi.spyOn(fs, "open").mockImplementation(async (...args: Parameters<typeof fs.open>) => {
      const handle = await open(...args);
      if (claimed && args[0] === file()) active = false;
      return handle;
    });
    return port({
      claim: async () => { claimed = true; return true; },
      current: () => active,
    });
  }

  it("检查残行期间宿主撤回，不能追加提示、通知清理或解析模型步骤", async () => {
    const resolveStep = vi.fn(async () => ({ provider: {
      id: "resolved", async *chat() { yield { type: "text" as const, text: "answer" }; },
    } }));
    const { completed } = fixture({
      providerFactory: () => ({ id: "live", resolveStep, async *chat() { throw new Error("unexpected fallback"); } }),
    });
    await send("before");
    const prior = await raw();
    const pendingInput = expireBeforeAppend();
    const onTurnStart = vi.fn();
    await send("withdrawn", { pendingInput, onTurnStart });
    expect(pendingInput.claim).toHaveBeenCalledOnce();
    expect(pendingInput.stored).not.toHaveBeenCalled();
    expect(await raw()).toBe(prior);
    expect(onTurnStart).not.toHaveBeenCalled();
    expect(resolveStep).toHaveBeenCalledOnce();
    expect(completed).toEqual(["before"]);
  });

  it.each(["snapshot", "delta"] as const)("插话 %s 按自身凭据复核，单项撤回不影响其他输入", async (kind) => {
    const { requests, errors } = fixture();
    let active = true;
    const base = port({ current: () => active, stored: async () => { active = false; } });
    const stale = expireBeforeAppend();
    const valid = port({ current: () => true });
    await Promise.all([
      send("base", { pendingInput: base }),
      ...(kind === "delta" ? [steer("one", port({ current: () => true }))] : []),
      steer("withdrawn", stale),
      steer("invalid", port({ current: () => { throw new Error("private"); } })),
      steer("extra", valid),
    ]);
    const accepted = kind === "delta" ? ["base", "one", "extra"] : ["base", "extra"];
    expect(stale.stored).not.toHaveBeenCalled();
    expect(valid.stored).toHaveBeenCalledOnce();
    expect(requests).toEqual([accepted]);
    expect(await transcript()).toEqual([...accepted, "answer"]);
    expect(await raw()).not.toMatch(/withdrawn|invalid|private/);
    expect(errors).toEqual([]);
  });

  it.each(["queued", "recovered", "signal", "start"] as const)(
    "提示已落盘后停止 %s，保留一次原始输入和一次中止终态", async (scenario) => {
      const control = new AbortController();
      const { requests, outcomes, errors } = fixture();
      const dispositions: string[] = [];
      const onTurnStart = vi.fn(() => { if (scenario === "start") runtime.stop("session"); });
      const item = port({ stored: async () => {
        await Promise.resolve();
        if (scenario === "signal") control.abort();
        else if (scenario !== "start") runtime.stop("session");
      } });
      const first = send("before");
      if (scenario !== "queued") await first;
      await Promise.all([
        first,
        send("stopped", {
          pendingInput: item, ...(scenario !== "queued" && { onTurnStart }),
          onDisposition: (status) => dispositions.push(status),
          ...(scenario === "signal" && { signal: control.signal }),
        }),
        send("later"),
      ]);
      expect(dispositions).toEqual(scenario === "queued" ? ["queued", "started"] : ["started"]);
      expect(onTurnStart).toHaveBeenCalledTimes(scenario === "queued" ? 0 : 1);
      expect(outcomes).toEqual([["before", false, "stop"], ["stopped", true, "aborted"], ["later", false, "stop"]]);
      expect(errors).toEqual([]);
      expect(item.claim).toHaveBeenCalledOnce();
      expect(item.stored).toHaveBeenCalledOnce();
      expect(requests).toEqual([["before"], ["before", "answer", "stopped", "later"]]);
      expect(await transcript()).toEqual(["before", "answer", "stopped", "later", "answer"]);
      const rows = (await raw()).trim().split("\n").map((line) => JSON.parse(line));
      expect(rows.filter((row) => row.turnId === "stopped" && row.completion)).toMatchObject([
        { completion: { aborted: true, finishReason: "aborted" } },
      ]);
    },
  );

  it.each(["throw", "return"] as const)("处理器在入账前停止并 %s，不能用半处理的消息覆盖原件", async (mode) => {
    const { requests, outcomes, errors } = fixture({
      pluginsForSession: () => [{
        name: "check-processor",
        activate(ctx) {
          ctx.registerMessageProcessor({
            name: "check-input", order: 0,
            async process(message, context) {
              if (messageText(message) === "original") {
                message.parts.splice(0, 1, { type: "text", text: "changed" });
                runtime.stop("session");
                if (mode === "throw") context.signal.throwIfAborted();
              }
              return message;
            },
          });
        },
      }],
    });
    await send("input", { text: { role: "user", parts: [{ type: "text", text: "original" }] }, pendingInput: port() });
    await send("next");
    expect(outcomes).toEqual([["input", true, "aborted"], ["next", false, "stop"]]);
    expect(requests).toEqual([["original", "next"]]);
    expect(await transcript()).toEqual(["original", "next", "answer"]);
    expect(errors).toEqual([]);
  });

  it("写入完成但路由已经释放时不重新发布助手占位或调用模型", async () => {
    const { requests, outcomes } = fixture();
    let closing: Promise<void> | undefined;
    const onTurnStart = vi.fn();
    const pendingInput = port({ stored: async () => { closing = runtime.dispose("session"); } });
    await send("retired", { pendingInput, onTurnStart });
    await closing;
    expect(onTurnStart).not.toHaveBeenCalled();
    expect(outcomes).toEqual([]);
    expect(requests).toEqual([]);
    expect(await transcript()).toEqual(["retired"]);
    expect(runtime.hasRunningRoutes()).toBe(false);
  });
});

describe("独立消息认领和转录", () => {
  it.each(["complete", "partial"] as const)("缺换行的 %s 行保留原字节，新提示单独成行且完成刷盘才清理", async (tail) => {
    const prior = encodeTurnV2("old", new Date(0).toISOString(), [
      { role: "user", parts: [{ type: "text", text: "old" }] },
    ]);
    const original = tail === "complete" ? prior.trimEnd() : prior + '{"type":"turn-v2","messages":[';
    await fs.writeFile(file(), original, "utf8");
    const append = vi.spyOn(fs, "appendFile");
    const { requests } = fixture();
    const snapshots: string[][] = [];
    await send("current", { pendingInput: port({ stored: async () => { snapshots.push(await transcript()); } }) });
    expect(snapshots).toEqual([["old", "current"]]);
    expect((await raw()).startsWith(original + "\n")).toBe(true);
    expect(append.mock.calls[0]?.[2]).toMatchObject({ flush: true });
    expect(requests).toHaveLength(1);
    expect(await transcript()).toEqual(["old", "current", "answer"]);
  });

  it("构建后按真实工作区认领，先有提示快照，再清理和执行；清理失败不重发", async () => {
    const { events, requests, completed, errors, log } = fixture({ workspaceRootFor: ({ messageId }) => path.join(root, messageId) });
    const snapshots: string[][] = [];
    const pendingInput = port({
      claim: async () => { events.push("claim"); snapshots.push(await transcript()); return true; },
      stored: async () => {
        events.push("stored");
        snapshots.push(await transcript());
        throw new Error("private cleanup");
      },
    });
    const first = send("one");
    const second = send("two", { pendingInput, onTurnStart: () => events.push("started") });
    const third = send("three");
    expect(pendingInput.claim).not.toHaveBeenCalled();
    await Promise.all([first, second, third]);
    expect(pendingInput.claim).toHaveBeenCalledExactlyOnceWith({
      kind: "queue", turnId: "two", workspaceRoot: path.join(root, "two"),
    });
    expect(pendingInput.stored).toHaveBeenCalledOnce();
    expect(snapshots).toEqual([["one", "answer"], ["one", "answer", "two"]]);
    expect(events).toEqual(["chat", "claim", "stored", "started", "chat", "chat"]);
    expect(requests.at(-1)).toEqual(["one", "answer", "two", "answer", "three"]);
    expect(completed).toEqual(["one", "two", "three"]);
    expect(errors).toEqual([]);
    expect(JSON.stringify(log.mock.calls)).not.toContain("private cleanup");
  });

  it.each(["return", "throw"] as const)("拒绝 %s 无历史、无提示、无模型调用，后继正常发送", async (mode) => {
    const { requests, errors, completed, log } = fixture();
    const pendingInput = port({ claim: async () => {
      if (mode === "throw") throw new Error("private input");
      return false;
    } });
    const onTurnStart = vi.fn();
    await Promise.all([send("base"), send("blocked", { pendingInput, onTurnStart }), send("later")]);
    expect(pendingInput.claim).toHaveBeenCalledOnce();
    expect(pendingInput.stored).not.toHaveBeenCalled();
    expect(onTurnStart).not.toHaveBeenCalled();
    expect(requests).toEqual([["base"], ["base", "answer", "later"]]);
    expect(await transcript()).toEqual(["base", "answer", "later", "answer"]);
    expect(completed).toEqual(["base", "later"]);
    expect(errors.map(([id]) => id)).toEqual(["blocked"]);
    expect(JSON.stringify([errors, log.mock.calls])).not.toContain("private input");
  });

  it.each(["missing", "skipped", "failed"] as const)("没有实际转录写入 %s 时不能调用 stored 或启动", async (mode) => {
    const { requests, completed, errors } = fixture(mode === "missing" ? { persistDir: undefined } :
      { transcriptFileFor: () => mode === "skipped" ? null : root });
    const pendingInput = port();
    await send("unsaved", { pendingInput });
    expect(pendingInput.stored).not.toHaveBeenCalled();
    expect(requests).toEqual([]);
    expect(completed).toEqual([]);
    expect(errors.map(([id]) => id)).toEqual(["unsaved"]);
  });

  it("构建失败或排队时已被取消的请求不认领", async () => {
    fixture({ pluginsForSession: () => { throw new Error("build failed"); } });
    const failed = port();
    const cancelled = port();
    const control = new AbortController();
    const first = send("failed", { pendingInput: failed });
    const second = send("cancelled", { pendingInput: cancelled, signal: control.signal });
    control.abort();
    await Promise.all([first, second]);
    expect(failed.claim).not.toHaveBeenCalled();
    expect(cancelled.claim).not.toHaveBeenCalled();
  });

  it("认领期间调用者取消，迟到同意不能写提示或启动，其他排队仍独立执行", async () => {
    const { requests, completed, errors } = fixture();
    const control = new AbortController();
    const pendingInput = port({ claim: async () => { control.abort(); return true; } });
    await Promise.all([send("cancelled", { signal: control.signal, pendingInput }), send("other")]);
    expect(pendingInput.claim).toHaveBeenCalledOnce();
    expect(pendingInput.stored).not.toHaveBeenCalled();
    expect(requests).toEqual([["other"]]);
    expect(await transcript()).toEqual(["other", "answer"]);
    expect(completed).toEqual(["other"]);
    expect(errors).toEqual([]);
  });

  it("排队后修改原请求不能绕过最初的认领或改变已接收的正文", async () => {
    const { requests } = fixture();
    const pendingInput = port();
    const request: RuntimeSendRequest = {
      sessionId: "session", routeId: "main", taskId: "", messageId: "later", pendingInput,
      text: { role: "user", parts: [{ type: "text", text: "accepted" }] },
    };
    const first = send("base");
    const waiting = runtime.send(request);
    delete request.pendingInput;
    if (typeof request.text !== "string") request.text.parts.splice(0, 1, { type: "text", text: "changed" });
    await Promise.all([first, waiting]);
    expect(pendingInput.claim).toHaveBeenCalledOnce();
    expect(requests.at(-1)?.at(-1)).toBe("accepted");
    expect(await transcript()).toEqual(["base", "answer", "accepted", "answer"]);
  });
});

describe("插话在活动轮内逐项入账", () => {
  it("纯附件插话的原始引用在确认时可读，清理失败后凭据不能再次投递", async () => {
    const { requests } = fixture();
    const ref = { key: "sha256:" + "a".repeat(64), mediaType: "image/png", byteLength: 21 };
    const attachment = {
      type: "attachment" as const, name: "image.png", source: ref,
      representations: [{ kind: "image" as const, content: ref }],
    };
    const text = { role: "user" as const, parts: [attachment] };
    const snapshots: unknown[] = [];
    const pendingInput = port({
      claim: async () => false,
      stored: async () => {
        snapshots.push(decodeTranscript(await raw()).history.at(-1)?.parts);
        throw new Error("cleanup failed");
      },
    });
    pendingInput.claim.mockResolvedValueOnce(true);
    await Promise.all([
      send("base"), send("first", { interactionMode: "steer", pendingInput, text }),
      send("retry", { interactionMode: "steer", pendingInput, text }),
    ]);
    expect(snapshots).toEqual([[attachment]]);
    expect(pendingInput.stored).toHaveBeenCalledOnce();
    expect(requests).toHaveLength(1);
    const saved = decodeTranscript(await raw()).history.flatMap((message) => message.parts);
    expect(saved.filter((part) => part.type === "attachment")).toEqual([attachment]);
  });

  it("混合队列和相同正文按各自凭据隔离，拒绝项不影响相邻输入", async () => {
    const snapshots: string[][] = [];
    const { requests, errors, completed } = fixture();
    const targets: Target[] = [];
    const accepted = () => port({
      claim: async (target) => { targets.push(target); return true; },
      stored: async () => { snapshots.push(await transcript()); },
    });
    const rejected = port({ claim: async () => { throw new Error("private"); } });
    const unavailable = port({ claim: async () => false });
    await Promise.all([
      send("base"), steer("legacy"), steer("first", accepted()), send("queued", { pendingInput: accepted() }),
      steer("rejected", rejected), steer("unavailable", unavailable),
      send("duplicate", { text: "first", interactionMode: "steer", pendingInput: accepted() }),
    ]);
    const active = { kind: "steer", turnId: "base", workspaceRoot: root };
    expect(targets).toEqual([active, active, { kind: "queue", turnId: "queued", workspaceRoot: root }]);
    expect(rejected.claim).toHaveBeenCalledOnce();
    expect(unavailable.claim).toHaveBeenCalledOnce();
    expect(rejected.stored).not.toHaveBeenCalled();
    expect(unavailable.stored).not.toHaveBeenCalled();
    expect(snapshots).toEqual([
      ["base", "legacy", "first"], ["base", "legacy", "first", "first"],
      ["base", "legacy", "first", "first", "answer", "queued"],
    ]);
    expect(requests).toEqual([snapshots[1], snapshots[2]]);
    expect(await transcript()).toEqual([...snapshots[2], "answer"]);
    expect(completed).toEqual(["base", "queued"]);
    expect(errors).toEqual([]);
  });

  it("一条插话增量落盘失败时不纳入下一次快照，其他记录可恢复且模型只收到一次", async () => {
    const { requests, errors, log } = fixture();
    const original = fs.appendFile;
    const failedRows: string[] = [];
    vi.spyOn(fs, "appendFile").mockImplementation(async (...args: Parameters<typeof fs.appendFile>) => {
      if (args[0] === file() && String(args[1]).includes("blocked")) {
        failedRows.push(JSON.parse(String(args[1])).type);
        await original(file(), String(args[1]).slice(0, 15), "utf8");
        throw new Error("private storage failure");
      }
      return original(...args);
    });
    const a = port({ stored: async () => { throw new Error("cleanup failed"); } });
    const b = port();
    const c = port();
    await Promise.all([send("base"), steer("a", a), steer("blocked", b), steer("c", c)]);
    expect(failedRows).toEqual(["turn-delta"]);
    expect(requests).toEqual([["base", "a", "c"]]);
    expect(await transcript()).toEqual(["base", "a", "c", "answer"]);
    expect(a.stored).toHaveBeenCalledOnce();
    expect(b.claim).toHaveBeenCalledOnce();
    expect(b.stored).not.toHaveBeenCalled();
    expect(c.stored).toHaveBeenCalledOnce();
    expect(errors).toEqual([]);
    expect(JSON.stringify(log.mock.calls)).not.toContain("private storage failure");
  });

  it("最后一条插话只写入半行，已完成的消息和回答仍能恢复", async () => {
    const { requests } = fixture();
    const original = fs.appendFile;
    vi.spyOn(fs, "appendFile").mockImplementation(async (...args: Parameters<typeof fs.appendFile>) => {
      if (args[0] === file() && String(args[1]).includes("partial")) {
        await original(file(), '{"type":"turn-delta",', "utf8");
        throw new Error("partial write");
      }
      return original(...args);
    });
    const failed = port();
    await Promise.all([send("base"), steer("first", port()), steer("partial", failed)]);
    expect(failed.stored).not.toHaveBeenCalled();
    expect(requests).toEqual([["base", "first"]]);
    expect(await transcript()).toEqual(["base", "first", "answer"]);
  });

  it("多条插话在第一次摘要前已写入且真实压缩后仍保留全部原文", async () => {
    const suite = staticSpineSuite();
    const messages = Array.from({ length: 9 }, (_, index) => "extra-" + index);
    const snapshots: string[][] = [];
    const inputs: string[][] = [];
    const append = vi.spyOn(fs, "appendFile");
    fixture({
      sessionSpine: () => ({
        ...suite, session: { ...suite.session, createSessionPlugin: (options) => suite.session.createSessionPlugin({
          ...options, compaction: { maxContextTokens: 1, keepRecent: 6 },
        }) },
      }),
      providerFactory: () => ({
        id: "provider",
        async *chat({ messages }) {
          inputs.push(messages.map(messageText));
          snapshots.push(await transcript());
          yield { type: "text", text: inputs.length === 1 ? "summary" : "answer" };
        },
      }),
    });
    const receipts = messages.map(() => port());
    await Promise.all([send("base"), ...messages.map((id, index) => steer(id, receipts[index]))]);
    expect(snapshots).toEqual([["base", ...messages], ["base", ...messages]]);
    expect(inputs[1].slice(-6)).toEqual(messages.slice(-6));
    expect(await transcript()).toEqual(["base", ...messages, "answer"]);
    expect(receipts.every((receipt) => receipt.stored.mock.calls.length === 1)).toBe(true);
    const confirmed = append.mock.calls.filter(([, , options]) =>
      typeof options === "object" && options && "flush" in options && options.flush);
    expect(confirmed).toHaveLength(messages.length);
    expect(confirmed.slice(1).every(([, line]) => JSON.parse(String(line)).type === "turn-delta")).toBe(true);
  });

  it.each([false, true])("模型步后抵达的插话依据实际吸收或升级认领，有下一步 %s", async (more) => {
    let late: Promise<void> | undefined;
    const pendingInput = port();
    const snapshots: string[][] = [];
    let count = 0;
    const { completed, errors } = fixture({
      providerFactory: () => ({
        id: "provider",
        async *chat() {
          count++;
          if (count === 1) {
            late = steer("extra", pendingInput);
            if (more) {
              yield { type: "toolCall", id: "call", toolName: "Unknown", args: {} };
              return;
            }
          } else {
            snapshots.push(await transcript());
          }
          yield { type: "text", text: "answer" };
        },
      }),
    });
    await send("initial");
    await late;
    expect(pendingInput.claim).toHaveBeenCalledExactlyOnceWith({
      kind: more ? "steer" : "queue", turnId: more ? "initial" : "extra", workspaceRoot: root,
    });
    expect(pendingInput.stored).toHaveBeenCalledOnce();
    expect(snapshots[0].at(-1)).toBe("extra");
    expect((await transcript()).filter((text) => text === "extra")).toEqual(["extra"]);
    expect(completed).toEqual(more ? ["initial"] : ["initial", "extra"]);
    expect(errors).toEqual([]);
  });

  it("第一条插话等待认领时停止，未触碰的第二条依旧能升级为独立输入", async () => {
    const { requests, errors } = fixture();
    const stopped = port({ claim: async () => { runtime.stop("session"); return true; } });
    const later = port();
    await Promise.all([send("base"), steer("stop", stopped), steer("later", later)]);
    expect(stopped.claim).toHaveBeenCalledOnce();
    expect(stopped.stored).not.toHaveBeenCalled();
    expect(later.claim).toHaveBeenCalledExactlyOnceWith({ kind: "queue", turnId: "later", workspaceRoot: root });
    expect(requests).toEqual([["base", "later"]]);
    expect(await transcript()).toEqual(["base", "later", "answer"]);
    expect(errors).toEqual([]);
  });

  it("插话已存入转录时停止，内存历史与落盘保持一致，后续队列不会再认领该条", async () => {
    const { requests, errors } = fixture();
    const item = port({ stored: async () => { runtime.stop("session"); } });
    await Promise.all([send("base"), steer("extra", item), send("later")]);
    expect(item.claim).toHaveBeenCalledOnce();
    expect(item.stored).toHaveBeenCalledOnce();
    expect(requests).toEqual([["base", "extra", "later"]]);
    expect(await transcript()).toEqual(["base", "extra", "later", "answer"]);
    expect(errors).toEqual([]);
  });

  it("释放时不接受在途插话的迟到认领，其他未开始的插话也不升级", async () => {
    const { errors, requests } = fixture();
    let closing: Promise<void> | undefined;
    const active = port({ claim: async () => { closing = runtime.dispose("session"); return true; } });
    const later = port();
    await Promise.all([send("base"), steer("active", active), steer("later", later)]);
    await closing;
    expect(active.claim).toHaveBeenCalledOnce();
    expect(active.stored).not.toHaveBeenCalled();
    expect(later.claim).not.toHaveBeenCalled();
    expect(await transcript()).toEqual(["base"]);
    expect(requests).toEqual([]);
    expect(errors).toEqual([]);
  });

  it("释放未消费插话不触发认领和错误", async () => {
    let late: Promise<void> | undefined;
    let closing: Promise<void> | undefined;
    const pendingInput = port();
    const { errors } = fixture({
      providerFactory: () => ({
        id: "provider",
        async *chat() {
          late = steer("extra", pendingInput);
          closing = runtime.dispose("session");
          yield { type: "text", text: "answer" };
        },
      }),
    });
    await send("initial");
    await Promise.all([late, closing]);
    expect(pendingInput.claim).not.toHaveBeenCalled();
    expect(pendingInput.stored).not.toHaveBeenCalled();
    expect(errors).toEqual([]);
  });
});

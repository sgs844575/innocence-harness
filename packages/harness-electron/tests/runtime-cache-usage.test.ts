import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { CacheUsage, ContextUsageSnapshot } from "@innocenceharness/harness-context-meter";
import type { HarnessEvent } from "@innocenceharness/harness-session";
import { createMockProvider } from "@innocenceharness/provider-mock";
import { DEFAULT_SETTINGS, HarnessRuntime, decodeTranscript, staticSpineSuite, type RuntimeOptions } from "../src";

type Snapshot = ContextUsageSnapshot & { contextWindow?: number };
const breakdown = (messages: number) => ({ systemPrompt: 0, skills: 0, systemTools: 0, mcpTools: 0, messages, other: 0 });
const counts = (inputTokens: number, cachedInputTokens: number, reported: number, requests: number): CacheUsage =>
  ({ inputTokens, cachedInputTokens, coverage: { version: 1, reported, requests } });
const step = (inputTokens: number, cache: CacheUsage, modelId = "a", contextWindow?: number): HarnessEvent => ({
  type: "contextUsage", snapshot: { inputTokens, breakdown: breakdown(inputTokens), cache, modelId }, contextWindow,
});
const missing: HarnessEvent = { type: "cacheUsage", cache: counts(0, 0, 0, 1) };

let persistDir: string;
const runtimes: HarnessRuntime[] = [];
beforeEach(async () => { persistDir = await fs.mkdtemp(path.join(os.tmpdir(), "meter-")); });
afterEach(async () => {
  await Promise.all(runtimes.splice(0).map(runtime => runtime.disposeAll()));
  await fs.rm(persistDir, { recursive: true, force: true });
});

async function latest(sessionId = "one") {
  return decodeTranscript(await fs.readFile(path.join(persistDir, sessionId + ".jsonl"), "utf8")).contextUsage;
}

/** 替换模型步的事件来源，保留路由生命周期、会话总线和转录写入。 */
function setup(contextUsageBaseFor?: RuntimeOptions["contextUsageBaseFor"]) {
  const suite = staticSpineSuite();
  const events: HarnessEvent[][] = [];
  const snapshots: Snapshot[] = [];
  let generation = 1;
  let seq = 0;
  const createRunLoop = vi.fn<typeof suite.loop.createRunLoop>(deps => async input => {
    deps.history.push(input, { role: "assistant", parts: [{ type: "text", text: "Done" }] });
    for (const event of events.shift()!) deps.onEvent(event);
    return { turns: 1, finalText: "Done", aborted: false, stepMetadata: [], completion: { finishReason: "stop", aborted: false } };
  });
  const runtime = new HarnessRuntime({
    settings: () => DEFAULT_SETTINGS,
    configurationKey: () => String(generation),
    pluginsForSession: () => [],
    providerFactory: () => createMockProvider({ turns: [] }),
    sessionSpine: () => ({ ...suite, loop: { ...suite.loop, createRunLoop } }),
    persistDir, contextUsageBaseFor,
    hooks: {
      onDelta() {}, onThinking() {}, onTool() {}, onCompleted() {}, log() {},
      onContextUsage: (_session, snapshot) => snapshots.push(snapshot),
      askPermission: async () => "deny",
      onError: (_s, _m, message) => { throw new Error(message); },
    },
  });
  runtimes.push(runtime);
  return {
    runtime, snapshots, createRunLoop,
    rebuild() { generation++; },
    send(batch: HarnessEvent[], sessionId = "one", routeId = "main") {
      events.push(batch);
      return runtime.send({ sessionId, routeId, taskId: "", text: "hello", messageId: String(++seq) });
    },
  };
}

it("一次模型步的多个尝试只累计一次，未返回读取量的真实容量不稀释已确认输入", async () => {
  const { send, snapshots } = setup();
  await send([step(1000, counts(1000, 800, 1, 1), "a", 4096), step(200, counts(200, 20, 1, 2))]);
  await send([step(600, counts(0, 0, 0, 1), "b", 8192), missing]);
  expect(snapshots).toHaveLength(4);
  expect(snapshots.map(snapshot => snapshot.cache)).toEqual([
    counts(1000, 800, 1, 1), counts(1200, 820, 2, 3), counts(1200, 820, 2, 4), counts(1200, 820, 2, 5),
  ]);
  expect(snapshots[1]).not.toHaveProperty("contextWindow");
  expect(snapshots[3]).toEqual({
    inputTokens: 600, breakdown: breakdown(600), modelId: "b", contextWindow: 8192, cache: counts(1200, 820, 2, 5),
  });
  expect(await latest()).toEqual(snapshots[3]);
});

it("没有真实容量也保存内部累计，重启后首个完整回报覆盖原空容量", async () => {
  const first = setup();
  await first.send([missing, { type: "cacheUsage", cache: { ...counts(0, 0, 0, 1), coverage: {
    version: 1, reported: 0, requests: 1, invalid: 1,
  } } }]);
  await first.runtime.disposeAll();
  const seed = await latest();
  expect(seed).toEqual({
    inputTokens: 0, breakdown: breakdown(0), cacheOnly: true,
    cache: { inputTokens: 0, cachedInputTokens: 0, coverage: { version: 1, reported: 0, requests: 2, invalid: 1 } },
  });
  const restarted = setup(() => seed);
  await restarted.send([step(200, counts(200, 0, 1, 1))]);
  expect(await latest()).toEqual({
    inputTokens: 200, breakdown: breakdown(200), modelId: "a",
    cache: { inputTokens: 200, cachedInputTokens: 0, coverage: { version: 1, reported: 1, requests: 3, invalid: 1 } },
  });
});

it("重建沿用上一次窗口与缓存，仅首条主路由增量读一次完整种子，回调不能改写累计", async () => {
  const seed = {
    inputTokens: 120, breakdown: breakdown(120), modelId: "before", contextWindow: 2050,
    cache: counts(200, 20, 1, 2),
  };
  const baseFor = vi.fn(() => seed);
  const { send, snapshots, runtime, rebuild, createRunLoop } = setup(baseFor);
  await send([missing], "one", "other");
  expect(baseFor).not.toHaveBeenCalled();
  expect(snapshots).toEqual([]);
  await send([missing]);
  expect(snapshots[0]).toEqual({ ...seed, cache: counts(200, 20, 1, 3) });
  snapshots[0]!.breakdown.messages = 1;
  snapshots[0]!.cache.coverage!.reported = 25;
  await runtime.dispose("one", "other");
  rebuild();
  await send([missing]);
  rebuild();
  await send([missing]);
  expect(createRunLoop).toHaveBeenCalledTimes(4);
  expect(baseFor).toHaveBeenCalledExactlyOnceWith("one");
  expect(await latest()).toEqual({ ...seed, cache: counts(200, 20, 1, 5) });
  expect(seed.breakdown.messages).toBe(120);
  expect(seed.cache.coverage?.reported).toBe(1);
});

it("无宿主播种时从现有主转录续算，独立会话互不影响，删除后同编号不复用旧数", async () => {
  const { send, runtime } = setup();
  await send([step(5, counts(5, 2, 1, 1), "old", 99)]);
  await send([step(7, counts(7, 1, 1, 1))], "two");
  await runtime.dispose("one", "main");
  await send([missing]);
  expect(await latest()).toEqual({
    inputTokens: 5, breakdown: breakdown(5), modelId: "old", contextWindow: 99, cache: counts(5, 2, 1, 2),
  });
  await runtime.dispose("one");
  await fs.unlink(path.join(persistDir, "one.jsonl"));
  await send([step(10, counts(10, 8, 1, 1))]);
  expect((await latest())?.cache).toEqual(counts(10, 8, 1, 1));
  expect((await latest("two"))?.cache).toEqual(counts(7, 1, 1, 1));
});

it("旧容量保留至下一次真实容量，只计算新请求的已核实输入，旧次数不推测", async () => {
  const legacy = {
    inputTokens: 120, breakdown: breakdown(120), modelId: "old", contextWindow: 500,
    cache: { inputTokens: 3000, cachedInputTokens: 900 },
  };
  const { send, snapshots } = setup(() => legacy);
  await send([missing, step(10, counts(10, 0, 1, 1))]);
  expect(snapshots[0]).toEqual({
    ...legacy, cache: { inputTokens: 0, cachedInputTokens: 0, coverage: { version: 1, reported: 0, legacy: true } },
  });
  expect(snapshots[1]?.cache).toEqual({
    inputTokens: 10, cachedInputTokens: 0, coverage: { version: 1, reported: 1, legacy: true },
  });
});

it.each(["reply", "usage", "legacy", "inherited", "own", "prompt", "empty", "route", "error", "aborted", "charged", "blank", "old-empty", "old-blank"])(
  "历史没有计量行时以本会话实际调用为依据标记未知历史，%s", async kind => {
    const messages = [{ role: "user", parts: [{ type: "text", text: "Q" }] }];
    if (kind !== "prompt" && kind !== "usage") messages.push({
      role: "assistant", parts: kind === "empty" ? [] : [{ type: "text", text: "Previous" }],
    });
    if (kind === "old-empty") messages[1]!.parts = [];
    if (kind.endsWith("blank")) messages[1]!.parts = [{ type: "text", text: "" }, { type: "thinking", text: "  " }];
    const fork = kind === "inherited" || kind === "own";
    const header = { type: "session-meta", id: "one", title: "Example", createdAt: 1, workspaceRoot: persistDir,
      ...(fork && { forkedFrom: { sessionId: "source" } }) };
    const row = { type: "turn-v2", at: "at", messages, turnId: fork ? "fork_seed" : "previous",
      ...(kind === "charged" && { completion: { finishReason: "error", aborted: false, usage: { inputTokens: 100 } } }),
      ...((kind === "error" || kind === "aborted") && { completion: { finishReason: kind, aborted: kind === "aborted" } }),
      ...(kind === "usage" && { completion: { finishReason: "stop", aborted: false, usage: { inputTokens: 1000, outputTokens: 30 } } }) };
    const rows = [header, kind === "legacy" || kind.startsWith("old-") ? { history: messages, at: "at" }
      : kind === "route" ? { ...row, type: "turn-v3", routeId: "other", parentTurnId: null } : row,
      ...(kind === "own" ? [{ ...row, turnId: "self" }] : [])];
    await fs.writeFile(path.join(persistDir, "one.jsonl"), rows.map(entry => JSON.stringify(entry)).join("\n") + "\n", "utf8");
    const { send, snapshots } = setup();
    await send([step(200, counts(200, 20, 1, 1))]);
    const legacy = ["reply", "legacy", "usage", "own", "charged"].includes(kind);
    expect(snapshots[0]?.cache).toEqual(legacy
      ? { inputTokens: 200, cachedInputTokens: 20, coverage: { version: 1, reported: 1, legacy: true } }
      : counts(200, 20, 1, 1));
  },
);

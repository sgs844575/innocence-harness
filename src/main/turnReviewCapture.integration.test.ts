import { existsSync } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { HarnessRuntime, DEFAULT_SETTINGS, staticSpineSuite, type RuntimeHooks } from "@innocenceharness/harness-electron";
import { createMockProvider } from "@innocenceharness/provider-mock";
import { createFsPlugin } from "@innocenceharness/tools-fs";
import type { TurnReviewRecord } from "@innocenceharness/task-workspace";
import { createSessionComposition } from "./pluginBoot/sessionComposition";
import { stagingBootPaths } from "./staging-paths";
import { createTurnReviewCapture } from "./turnReviewCapture";

let root: string;
let runtime: HarnessRuntime;
let records: TurnReviewRecord[];
let capture: ReturnType<typeof createTurnReviewCapture>;
const hooks: RuntimeHooks = {
  askPermission: async () => "allow", onError: vi.fn(), onCompleted: vi.fn(),
  onDelta() {}, onThinking() {}, onTool() {}, log() {},
};
const send = (messageId: string) => runtime.send({ messageId, sessionId: "s", taskId: "", routeId: "main", text: messageId });

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), "turn-review-session-"));
  vi.spyOn(os, "homedir").mockReturnValue(path.join(root, "home"));
  records = [];
  capture = createTurnReviewCapture(async (record) => { records.push(record); });
  vi.clearAllMocks();
});
afterEach(async () => {
  await runtime?.disposeAll();
  vi.restoreAllMocks();
  await fs.rm(root, { recursive: true, force: true });
});

it.runIf(existsSync(stagingBootPaths().kernelPath))("真实暂存工厂跨两次排队请求复用，观察到完整已核实的写入", async () => {
  const composition = createSessionComposition({
    resolvePaths: stagingBootPaths, getWorkspaceRoot: () => root, getMemoryUserRoot: () => path.join(root, "user"),
    getPluginDataRoot: () => path.join(root, "plugins"), getUserPluginRoot: () => path.join(root, "missing-plugins"),
    enableHmrWatcher: false, log: () => {}, observeWrite: capture.observeWrite,
  });
  const settings = { ...DEFAULT_SETTINGS, workspaceRoot: root };
  const built = vi.fn();
  runtime = new HarnessRuntime({
    hooks, settings: () => settings, runWithTurn: capture.runWithTurn,
    sessionScope: async () => (await composition.ensureBoot()).createSessionScope(),
    sessionSpine: async () => (await composition.ensureBoot()).spine,
    pluginsForSession: async (ctx) => {
      built();
      const plugins = await composition.composePlugins(root, undefined, settings, ctx);
      return plugins.filter((plugin) => plugin.name === "fs");
    },
    providerFactory: () => createMockProvider({ turns: [
      { toolCalls: [{ toolName: "Write", args: { path: "a", content: "one" } }] },
      { text: "first done" },
      { toolCalls: [{ toolName: "Edit", args: { path: "a", old_string: "one", new_string: "two" } }] },
      { text: "second done" },
    ] }),
  });
  try {
    await Promise.all([send("first"), send("second")]);
    expect(hooks.onError).not.toHaveBeenCalled();
    expect(built).toHaveBeenCalledOnce();
    expect(records.map(({ turnId, issues, files }) => [turnId, issues, files.map((f) => f.sources)])).toEqual([
      ["first", [], [["write"]]], ["second", [], [["edit"]]],
    ]);
    expect(records[0].files[0].before).toBeNull();
    expect(records[1].files[0].before).toEqual(records[0].files[0].after);
    expect(Buffer.from(records[1].files[0].after!).toString()).toBe("two");
  } finally {
    await runtime.disposeAll();
    await composition.disposePluginBoot();
  }
});

it("命令只有执行后才标记未核实，拒绝或只读调用不触发", async () => {
  const execute = vi.fn(async () => ({ content: "ok" }));
  runtime = new HarnessRuntime({
    settings: () => ({ ...DEFAULT_SETTINGS, workspaceRoot: root, permissionMode: "ask" }),
    hooks: { ...hooks, askPermission: async (_, id) => id === "denied" ? "deny" : "allow" },
    runWithTurn: capture.runWithTurn, sessionSpine: () => staticSpineSuite(),
    pluginsForSession: () => [createFsPlugin(capture), {
      name: "action",
      activate(ctx) {
        ctx.registerTool({
          name: "Action", readOnly: false, sideEffect: "process", parameters: { type: "object" },
          description: "Run an action", permissionResource: () => ({ action: "execute", kind: "command", scope: "test" }),
          execute,
        });
      },
    }],
    providerFactory: () => createMockProvider({ turns: [
      { toolCalls: [{ toolName: "Action" }] }, { text: "denied" },
      { toolCalls: [{ toolName: "Action" }] }, { text: "executed" },
      { toolCalls: [{ toolName: "Read", args: { path: "missing" } }] }, { text: "read" },
    ] }),
  });
  await send("denied");
  await send("allowed");
  await send("readonly");
  expect(hooks.onError).not.toHaveBeenCalled();
  expect(execute).toHaveBeenCalledOnce();
  expect(records.map((record) => record.issues)).toEqual([[], ["unverified"], []]);
  expect(records.every((record) => record.files.length === 0)).toBe(true);
});

it("实际写入后停止保存已完成的证据并注明中断", async () => {
  runtime = new HarnessRuntime({
    settings: () => ({ ...DEFAULT_SETTINGS, workspaceRoot: root }),
    hooks: { ...hooks, onTool: (_, __, event) => { if (event.type === "toolResult") runtime.stop("s"); } },
    sessionSpine: () => staticSpineSuite(),
    pluginsForSession: () => [createFsPlugin(capture)],
    runWithTurn: capture.runWithTurn,
    providerFactory: () => createMockProvider({ turns: [
      { toolCalls: [{ toolName: "Write", args: { path: "a", content: "value" } }] },
    ] }),
  });
  await send("interrupted");
  expect(records[0]).toMatchObject({ files: [{ path: "a", before: null }], issues: ["interrupted"] });
  expect(hooks.onCompleted).toHaveBeenCalledOnce();
});

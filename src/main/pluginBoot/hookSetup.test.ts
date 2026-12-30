import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import type { MessageProcessor } from "@innocenceharness/harness-session";
import { effectiveHooks, prepareHookSetup } from "./hookSetup";
import { createHookHistoryHost } from "../hookHistoryHost";
import { stagingBootPaths } from "../staging-paths";
import { createSessionComposition } from "./sessionComposition";

it("一次解析同时冻结声明和来源，显式空项目清单覆盖用户清单，生态插件各自独立", async () => {
  const user = [{ event: "turnEnd", command: "check" }];
  expect(effectiveHooks([], user)).toEqual({ hooks: [], hookSource: "project" });
  expect(effectiveHooks(undefined, user)).toEqual({ hooks: user, hookSource: "user" });
  expect(effectiveHooks(undefined, undefined)).toEqual({});
  const layer = effectiveHooks(user, user);
  const observe = vi.fn(() => ({ open: vi.fn() }));
  const shuttingDown = vi.fn(() => false);
  const factory = prepareHookSetup(layer, "/test", shuttingDown, observe);
  layer.hooks = [];
  layer.hookSource = "user";
  const a = factory.top(), b = factory.contributed("one", []), c = factory.contributed("two", []);
  expect(await a.getHooksConfig()).toBe(user);
  expect(b.observer).not.toBe(c.observer);
  expect(observe.mock.calls).toEqual([["project"], ["plugin", "one"], ["plugin", "two"]]);
  expect(a.getWorkspaceRoot()).toBe("/test");
  expect(b.isHostShuttingDown).toBe(shuttingDown);
  expect(await b.getHooksConfig()).toEqual([]);
});

it("观察端口缺失或抛错时保持原配置和退出路径", async () => {
  const layer = { hooks: ["unchanged"] };
  const observer = vi.fn(() => { throw new Error("unavailable"); });
  const setup = prepareHookSetup(layer, "dir", () => true, observer).top();
  expect(observer).toHaveBeenCalledExactlyOnceWith("unknown");
  expect(setup.observer).toBeUndefined();
  expect(await setup.getHooksConfig()).toEqual(layer.hooks);
  expect(setup.isHostShuttingDown?.()).toBe(true);
  expect(prepareHookSetup(layer, "dir").top().observer).toBeUndefined();
});

it.runIf(existsSync(stagingBootPaths().kernelPath))("分发工厂按装配时来源更新宿主，后续改配置不改历史归属", async () => {
  const home = mkdtempSync(path.join(os.tmpdir(), "hook-host-"));
  const workspace = path.join(home, "test");
  const user = path.join(home, ".innocence");
  const project = path.join(workspace, ".innocence");
  mkdirSync(user);
  mkdirSync(project, { recursive: true });
  const homeSpy = vi.spyOn(os, "homedir").mockReturnValue(home);
  const composition = createSessionComposition({
    resolvePaths: stagingBootPaths, getWorkspaceRoot: () => workspace, log: vi.fn(),
    enableHmrWatcher: false, getUserPluginRoot: () => path.join(home, "plugins"),
    getMemoryUserRoot: () => user,
  });
  const chat = { id: "chat", createdAt: 10, title: "Current", workspaceRoot: workspace, messages: [] };
  const host = createHookHistoryHost({ session: () => chat, changed: vi.fn() });
  const identity = { sessionId: "chat", routeId: "main" };
  const prepare = async () => {
    const plugins = await composition.composePlugins(workspace, undefined, undefined, identity, {
      observeHooks: host.scope(identity.sessionId, identity.routeId),
    });
    const hooks = plugins.find(entry => entry.name === "hooks");
    const factory = hooks && "plugin" in hooks ? hooks.plugin : undefined;
    expect(factory?.name).toBe("factory:hooks");
    const processors: MessageProcessor[] = [];
    const dispose = await factory!.apply({
      session: { registerProcessor: (item: MessageProcessor) => processors.push(item) },
      tools: { registerMiddleware: vi.fn() }, on: vi.fn(), logger: { log: vi.fn() },
    } as never);
    return async () => {
      try {
        await processors[0].process({ role: "user", parts: [{ type: "text", text: "Hello" }] }, {
          signal: new AbortController().signal, scope: { sessionId: "internal" },
        } as never);
      } finally {
        if (typeof dispose === "function") await dispose();
      }
    };
  };
  try {
    const declaration = "hooks:\n  - event: sessionStart\n    command: inspect --private\n";
    writeFileSync(path.join(user, "cordis.yml"), declaration, "utf8");
    const first = await prepare();
    writeFileSync(path.join(project, "plugins.yml"), declaration, "utf8");
    const second = await prepare();
    writeFileSync(path.join(project, "plugins.yml"), "hooks: []\n", "utf8");
    const empty = await prepare();
    await first();
    await second();
    await empty();
    const snapshot = host.read("chat");
    expect(snapshot.rows).toHaveLength(2);
    expect(snapshot.rows).toMatchObject([
      { source: "project", status: "denied", routeId: "main", hiddenArgs: true },
      { source: "user", status: "denied", routeId: "main", hiddenArgs: true },
    ]);
    expect(JSON.stringify(snapshot)).not.toContain("--private");
  } finally {
    host.dispose();
    await composition.disposePluginBoot();
    homeSpy.mockRestore();
    rmSync(home, { recursive: true, force: true });
  }
});

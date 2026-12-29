import { existsSync } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { DEFAULT_SETTINGS, type HarnessSettings } from "@innocenceharness/harness-electron";
import type { Provider } from "@innocenceharness/harness-providers";
import type { MessageProcessor } from "@innocenceharness/harness-session";
import { stagingBootPaths } from "../staging-paths";
import { createSessionComposition } from "./sessionComposition";
import { buildProviderFromSettings, createLiveModelProvider } from "./modelProvider";

function settings(id: string, window: number): HarnessSettings {
  return {
    ...DEFAULT_SETTINGS, activeProfileId: id, activeModel: "same",
    profiles: [{
      ...DEFAULT_SETTINGS.profiles[0], id, name: "Test", enabled: true, apiKey: "test-" + id, baseURL: "https://example.invalid/" + id,
      models: [{
        source: "manual", id: "same", contextWindow: window, maxInput: window - 500, maxOutput: 500,
        inputModalities: id === "a" ? ["text", "image"] : ["text"], selectedReasoningEffort: "medium",
        reasoningEfforts: ["low", "medium"], customParameters: { nested: { name: id } },
      }],
    }],
  };
}

type Config = { id: string; model: string; capabilities?: Record<string, boolean> };
const model = (v: Config) => ({ value: {}, modelId: v.model, providerId: v.id, capabilities: v.capabilities });

describe("每步动态模型", () => {
  it.each(["providerId", "modelId"] as const)("预算预审在工厂返回错误的 %s 时不能借用原模型单价", async (key) => {
    const load = vi.fn(async () => (input: Config) => ({ ...model(input), [key]: "different" }));
    const callGate = { begin: vi.fn() };
    await expect(buildProviderFromSettings({ importPlugin: load } as never, settings("a", 8192), { callGate }))
      .rejects.toThrow(/^Model identity mismatch$/);
    expect(callGate.begin).not.toHaveBeenCalled();
  });

  it.runIf(existsSync(stagingBootPaths().kernelPath))("分发目录只注册一次，服务和计划提醒按当前请求更新", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "live-model-"));
    let live = settings("a", 8192);
    const composition = createSessionComposition({
      resolvePaths: stagingBootPaths, getWorkspaceRoot: () => root, currentSettings: () => live,
      getUserPluginRoot: () => path.join(root, "no-plugins"), getMemoryUserRoot: () => root,
      getPluginDataRoot: () => root, enableHmrWatcher: false, log: () => {},
    });
    try {
      const boot = await composition.ensureBoot();
      const plugins = await composition.composePlugins(root, undefined, live);
      const providers: Provider[] = [];
      const processors: MessageProcessor[] = [];
      const permissions = boot.spine.permissions.createPermissionsService({
        mode: "ask", liveSettings: true, decider: { ask: async () => "deny" },
      });
      const ctx = {
        permissions,
        providers: { register: (p: Provider) => providers.push(p) },
        session: { registerProcessor: (p: MessageProcessor) => processors.push(p) },
      };
      const one = plugins.find((plugin) => plugin.name === "provider");
      const reminder = plugins.find((plugin) => plugin.name === "reminders");
      if (one && "apply" in one) await one.apply(ctx as never);
      if (reminder && "plugin" in reminder) await reminder.plugin?.apply(ctx as never);
      expect(providers).toHaveLength(1);
      expect(processors).toHaveLength(1);
      const resolved = () => providers[0]!.resolveStep!();
      const waiting = async () => {
        const message = { role: "user" as const, parts: [{ type: "text" as const, text: "Continue" }] };
        await processors[0]!.process(message, { signal: new AbortController().signal, scope: { sessionId: "s" } } as never);
        return message.parts.some((p) => p.text.includes("running under planning permission"));
      };
      expect(await resolved()).toMatchObject({ provider: { model: { providerId: "a", requestOptions: { contextWindow: 8192 } } } });
      expect(await waiting()).toBe(false);
      live = { ...settings("b", 32000), permissionMode: "plan" };
      permissions.engine.setMode("plan");
      expect(await waiting()).toBe(true);
      permissions.approvePlan();
      expect(await waiting()).toBe(false);
      expect(await resolved()).toMatchObject({ provider: { model: { providerId: "b", requestOptions: { contextWindow: 32000 } } } });
      expect(await waiting()).toBe(false);
    } finally {
      try { await composition.disposePluginBoot(); }
      finally { await fs.rm(root, { recursive: true, force: true, maxRetries: 3 }); }
    }
  }, 30_000);

  it("加载工厂前固定服务、凭据、参数与限制，下一步复用相同注册入口", async () => {
    let live = settings("a", 8192);
    const create = vi.fn(model);
    const load = vi.fn(async () => create);
    const read = vi.fn(() => live);
    const provider = createLiveModelProvider({ importPlugin: load } as never, read);
    expect(read).not.toHaveBeenCalled();
    const previous = provider.resolveStep();
    live.profiles[0].apiKey = "other";
    live.profiles[0].models[0].contextWindow = 6000;
    live.profiles[0].models[0].customParameters!.nested = { name: "changed" };
    live = settings("b", 32000);
    live.profiles[0].models[0].selectedReasoningEffort = "low";
    const next = await provider.resolveStep();
    expect(await previous).toMatchObject({
      provider: { id: "a" }, inputImage: true, limits: { contextWindow: 8192, maxInput: 7692, maxOutput: 500 },
    });
    expect(next).toMatchObject({
      provider: { id: "b" }, inputImage: false, limits: { contextWindow: 32000, maxInput: 31500, maxOutput: 500 },
    });
    expect(create.mock.calls.map(([config]) => config)).toMatchObject([
      { id: "a", apiKey: "test-a", baseURL: "https://example.invalid/a", reasoningEffort: "medium",
        customParameters: { nested: { name: "a" } } },
      { id: "b", apiKey: "test-b", reasoningEffort: "low", customParameters: { nested: { name: "b" } } },
    ]);
    expect(read).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(provider)).not.toContain("test-a");
  });

  it("失败不回退旧模型，不回显凭据；后续恢复可正常取新模型", async () => {
    const live = settings("a", 10000);
    const load = vi.fn(async () => model);
    const provider = createLiveModelProvider({ importPlugin: load } as never, () => live);
    expect((await provider.resolveStep()).provider.id).toBe("a");
    load.mockRejectedValueOnce(new Error("leak-test-a"));
    await expect(provider.resolveStep()).rejects.toThrow(/^Model configuration unavailable$/);
    load.mockResolvedValueOnce((v) => ({ ...model(v), providerId: "wrong" }));
    await expect(provider.resolveStep()).rejects.toThrow(/^Model configuration unavailable$/);
    expect((await provider.resolveStep()).provider.id).toBe("a");
  });

  it("取消后不创建迟到的模型，注册对象仍可用于下一次请求", async () => {
    const create = vi.fn(model);
    const load = vi.fn(async () => create);
    const provider = createLiveModelProvider({ importPlugin: load } as never, () => settings("a", 5000));
    const stop = new AbortController();
    const pending = provider.resolveStep(stop.signal);
    stop.abort();
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
    await expect(provider.resolveStep(stop.signal)).rejects.toMatchObject({ name: "AbortError" });
    expect(load).toHaveBeenCalledOnce();
    expect(create).not.toHaveBeenCalled();
    expect((await provider.resolveStep()).provider.id).toBe("a");
  });

  it("没有配置时沿用本地回复，后续激活模型不需要重新挂载", async () => {
    let live = { ...DEFAULT_SETTINGS, profiles: [] } as HarnessSettings;
    const load = vi.fn(async () => model);
    const provider = createLiveModelProvider({ importPlugin: load } as never, () => live, () => "en-US");
    let text = "";
    for await (const chunk of provider.chat({ system: "", messages: [], tools: [] })) {
      if (chunk.type === "text") text += chunk.text;
    }
    expect(text).toContain("local");
    expect(load).not.toHaveBeenCalled();
    live = settings("b", 4096);
    expect((await provider.resolveStep()).provider.id).toBe("b");
  });
});

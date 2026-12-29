import { expect, it, vi } from "vitest";
import { DEFAULT_SETTINGS, HarnessRuntime, staticSpineSuite, type HarnessSettings } from "../src";
import { createMockProvider } from "@innocenceharness/provider-mock";
import { convertArrayToReadableStream, MockLanguageModelV3 } from "ai/test";
import { createTestSession } from "./helpers/testSession";

it("动态会话只采用当前步骤的计量窗口，无窗口步骤不能从同名初始模型回填", async () => {
  const settings: HarnessSettings = {
    ...DEFAULT_SETTINGS, activeProfileId: "local", activeModel: "shared",
    profiles: [{
      id: "local", name: "Local", kind: DEFAULT_SETTINGS.profiles[0]!.kind, enabled: true, baseURL: "", apiKey: "",
      models: [{ id: "shared", source: "manual", contextWindow: 90_000, maxInput: 1 }],
    }],
  };
  const windows: Array<number | undefined> = [];
  const provider = {
    id: "local",
    model: { providerId: "local", modelId: "shared", value: new MockLanguageModelV3({
      provider: "local", modelId: "shared",
      async doStream() {
        return { stream: convertArrayToReadableStream([
          { type: "stream-start" as const, warnings: [] },
          { type: "text-start" as const, id: "t" },
          { type: "text-delta" as const, id: "t", delta: "Done" },
          { type: "finish" as const, finishReason: { unified: "stop" as const, raw: "stop" }, usage: {
            inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
            outputTokens: { total: 1, text: 1, reasoning: 0 },
          } },
        ]) };
      },
    }) },
    async *chat(): AsyncGenerator<never> { throw new Error("Unexpected fallback"); },
  };
  const runtime = new HarnessRuntime({
    liveSettings: true, settings: () => settings, pluginsForSession: () => [], sessionSpine: staticSpineSuite,
    providerFactory: () => ({
      id: "live", chat: provider.chat,
      resolveStep: async () => ({ provider, limits: windows.length ? undefined : { contextWindow: 50_000 } }),
    }),
    hooks: {
      onDelta() {}, onThinking() {}, onTool() {}, onCompleted() {},
      onContextUsage: (_id, snapshot) => windows.push(snapshot.contextWindow),
      onError: (_s, _m, error) => { throw new Error(error); },
      askPermission: async () => "deny", log() {},
    },
  });
  try {
    for (const messageId of ["first", "second"]) {
      await runtime.send({ sessionId: "window", taskId: "", routeId: "main", text: "Hello", messageId });
    }
    expect(windows).toEqual([50_000, undefined]);
  } finally { await runtime.disposeAll(); }
});

it("子代理继承父会话的模型输入预算，超限时不向服务发送请求", async () => {
  const doStream = vi.fn(async () => { throw new Error("Unexpected model call"); });
  const provider = {
    id: "child-limit",
    model: {
      providerId: "child-limit", modelId: "child", requestOptions: { maxInput: 5 },
      value: new MockLanguageModelV3({ doStream }),
    },
    async *chat(): AsyncGenerator<never> { throw new Error("Unexpected fallback"); },
  };
  const session = await createTestSession({ provider, spine: staticSpineSuite() });
  try {
    const child = await session.spawner.run({
      systemPrompt: "Summarize the input.", tools: "all", prompt: "x".repeat(100),
    });
    expect(child.completion?.finishReason).toBe("error");
    expect(doStream).not.toHaveBeenCalled();
  } finally {
    await session.dispose();
  }
});

it("injects the selected window through the staged spine and refreshes after settings changes", async () => {
  const suite = staticSpineSuite();
  const createSessionPlugin = vi.fn(suite.session.createSessionPlugin);
  let window = 100_000;
  const runtime = new HarnessRuntime({
    settings: () => ({
      ...DEFAULT_SETTINGS,
      activeProfileId: "configured",
      activeModel: "configured-model",
      profiles: [{
        id: "configured", name: "Configured", kind: "openai" as const,
        apiKey: "", baseURL: "", enabled: true,
        models: [{ id: "configured-model", contextWindow: window, source: "manual" as const }],
      }],
    }),
    pluginsForSession: () => [],
    providerFactory: () => createMockProvider({ turns: [{ text: "Done." }] }),
    sessionSpine: () => ({ ...suite, session: { ...suite.session, createSessionPlugin } }),
    hooks: {
      onDelta() {}, onThinking() {}, onTool() {}, onCompleted() {},
      onError: (_s, _m, e) => { throw new Error(String(e)); },
      askPermission: async () => "allow", log() {},
    },
  });
  try {
    await runtime.send({ sessionId: "window-test", taskId: "", routeId: "main", text: "Hello", messageId: "first" });
    expect(createSessionPlugin.mock.calls.at(-1)?.[0].compaction).toEqual({ contextWindow: 100_000 });
    window = 200_000;
    await runtime.send({ sessionId: "window-test", taskId: "", routeId: "main", text: "Continue", messageId: "second" });
    expect(createSessionPlugin.mock.calls.at(-1)?.[0].compaction).toEqual({ contextWindow: 200_000 });
  } finally {
    await runtime.disposeAll();
  }
});

it("同名模型按发起请求的服务和配置快照计量，不受请求中切换服务影响", async () => {
  const suite = staticSpineSuite();
  const createSessionPlugin = vi.fn(suite.session.createSessionPlugin);
  const settings: HarnessSettings = {
    ...DEFAULT_SETTINGS, activeProfileId: "second", activeModel: "shared",
    profiles: ["first", "second", "no-window"].map((id, index) => ({
      id, name: id, kind: DEFAULT_SETTINGS.profiles[0]!.kind, apiKey: "", baseURL: "", enabled: true,
      models: [{ id: "shared", source: "manual", contextWindow: [60_000, 90_000, undefined][index],
        maxInput: 32_000, maxOutput: 4_000 }],
    })),
  };
  const windows: Array<number | undefined> = [];
  const runtime = new HarnessRuntime({
    settings: () => settings,
    pluginsForSession: () => [],
    providerFactory: ({ activeProfileId }) => ({
      id: activeProfileId,
      model: { providerId: activeProfileId, modelId: "shared", value: new MockLanguageModelV3({
        provider: activeProfileId, modelId: "shared",
        async doStream() {
          settings.activeProfileId = "no-window";
          settings.profiles[1]!.models[0]!.contextWindow = 130_000;
          return { stream: convertArrayToReadableStream([
            { type: "stream-start" as const, warnings: [] },
            { type: "text-start" as const, id: "t" },
            { type: "text-delta" as const, id: "t", delta: "Done" },
            { type: "finish" as const, finishReason: { unified: "stop" as const, raw: "stop" }, usage: {
              inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
              outputTokens: { total: 1, text: 1, reasoning: 0 },
            } },
          ]) };
        },
      }) },
      async *chat() { throw new Error("Unexpected fallback"); },
    }),
    sessionSpine: () => ({ ...suite, session: { ...suite.session, createSessionPlugin } }),
    hooks: {
      onDelta() {}, onThinking() {}, onTool() {}, onCompleted() {},
      onContextUsage: (_id, snapshot) => windows.push(snapshot.contextWindow),
      onError: (_s, _m, e) => { throw new Error(String(e)); },
      askPermission: async () => "allow", log() {},
    },
  });
  try {
    for (const messageId of ["before", "after"]) {
      await runtime.send({ sessionId: "snapshot", taskId: "", routeId: "main", text: "Hello", messageId });
    }
    expect(windows).toEqual([90_000, undefined]);
    expect(createSessionPlugin.mock.calls[0]![0].compaction)
      .toMatchObject({ contextWindow: 90_000, maxInput: 32_000, maxOutput: 4_000 });
  } finally {
    await runtime.disposeAll();
  }
});

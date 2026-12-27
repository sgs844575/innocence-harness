import { beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_SETTINGS, type HarnessSettings, type ProviderProfile } from "@innocenceharness/harness-electron";
import { convertArrayToReadableStream, MockLanguageModelV3 } from "ai/test";
import type { buildProviderFromSettings } from "./pluginBoot/sessionComposition";
import { testProviderConnection } from "./harnessGlue";

const mocks = vi.hoisted(() => ({
  dataRoot: "",
  readFile: vi.fn(),
  writeFile: vi.fn(),
  waitForPending: vi.fn(),
  readCommitted: vi.fn<() => Promise<HarnessSettings>>(),
  resolve: vi.fn<(_boot: unknown, snapshot: HarnessSettings) => ReturnType<typeof buildProviderFromSettings>>(),
}));

vi.mock("electron", () => ({
  app: { isPackaged: false, getLocale: () => "en-US", getName: () => "InnocenceHarness" },
  dialog: {},
  Notification: { isSupported: () => false },
  powerMonitor: { getSystemIdleTime: () => 0, on: vi.fn(), removeListener: vi.fn() },
  shell: { openExternal: vi.fn() },
}));
vi.mock("node:fs/promises", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:fs/promises")>()),
  default: { readFile: mocks.readFile, writeFile: mocks.writeFile },
}));
vi.mock("./appDataRoot", () => ({ appDataRoot: () => mocks.dataRoot }));
vi.mock("./pluginBoot", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./pluginBoot")>()),
  createSessionComposition: () => ({
    ensureBoot: vi.fn(),
    disposePluginBoot: vi.fn(),
    pluginInventory: vi.fn(),
    agentModes: vi.fn(),
    skillCatalog: vi.fn(),
    composePlugins: vi.fn(),
    bundleLanguageServers: vi.fn(),
  }),
}));
vi.mock("./pluginBoot/sessionComposition", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./pluginBoot/sessionComposition")>()),
  buildProviderFromSettings: mocks.resolve,
}));
vi.mock("./sessions", () => ({
  getSession: vi.fn(),
  listSessions: vi.fn(() => []),
  createSession: vi.fn(),
  deleteSession: vi.fn(),
  listMessages: vi.fn(() => []),
  appendMessage: vi.fn(),
  updateMessage: vi.fn(),
  updateContextUsage: vi.fn(),
  runtimeTranscriptFileFor: vi.fn(),
  getContextUsage: vi.fn(),
  sessionSubagentHistoryFile: vi.fn(),
  adoptMessageId: vi.fn(),
  truncateMessagesFrom: vi.fn(),
}));
vi.mock("./logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock("./appWindow", () => ({ getMainWindow: () => undefined }));
vi.mock("./settingsMutationGate", () => ({
  createSettingsMutationGate: () => ({
    enqueue: vi.fn(),
    read: mocks.readCommitted,
    waitForPending: mocks.waitForPending,
  }),
}));

function profile(overrides: Partial<ProviderProfile> = {}): ProviderProfile {
  return {
    id: "p1",
    name: "Configured provider",
    kind: "openai",
    apiKey: "sk-test-secret",
    baseURL: "https://example.invalid/v1",
    enabled: true,
    models: [
      { id: "active-model", source: "manual" },
      { id: "selected-model", source: "manual" },
    ],
    ...overrides,
  };
}

  let committed: HarnessSettings;

function settings(overrides: Partial<HarnessSettings> = {}): HarnessSettings {
  return {
    ...structuredClone(DEFAULT_SETTINGS),
    profiles: [profile()],
    activeProfileId: "p1",
    activeModel: "active-model",
    ...overrides,
  };
}

function provider(modelId = "selected-model"): Awaited<ReturnType<typeof buildProviderFromSettings>> {
  return {
    id: "p1",
    model: {
      providerId: "p1",
      modelId,
      value: new MockLanguageModelV3({
        provider: "p1",
        modelId,
        doStream: {
          stream: convertArrayToReadableStream([
            { type: "stream-start", warnings: [] },
            { type: "text-start", id: "text-1" },
            { type: "text-delta", id: "text-1", delta: "OK" },
            { type: "text-end", id: "text-1" },
            {
              type: "finish",
              usage: {
                inputTokens: { total: 2, noCache: 2, cacheRead: 0, cacheWrite: 0 },
                outputTokens: { total: 1, text: 1, reasoning: 0 },
              },
              finishReason: { unified: "stop", raw: "stop" },
            },
          ]),
        },
      }),
    },
    async *chat(): AsyncGenerator<never> {
      throw new Error("Session execution is unavailable.");
    },
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.dataRoot = "D:/connection-test-data";
  mocks.waitForPending.mockResolvedValue(undefined);
  committed = settings({ profiles: [profile({ apiKey: "hydrated-fixture-key", apiKeyRef: "keys/p1.key" })] });
  mocks.resolve.mockResolvedValue(provider());
  mocks.readCommitted.mockImplementation(async () => committed);
});

describe("testProviderConnection", () => {
  it("is an exported host interface with the two saved target ids", () => {
    expect(testProviderConnection).toBeTypeOf("function");
    expect(testProviderConnection.length).toBe(2);
  });

  it("reads committed settings and never probes the offline fallback for an unknown profile", async () => {
    await expect(testProviderConnection("missing-profile", "selected-model")).resolves.toEqual({ ok: false, code: "noProfile" });

    expect(mocks.readCommitted).toHaveBeenCalledOnce();
    expect(mocks.readFile).not.toHaveBeenCalled();
    expect(mocks.resolve).not.toHaveBeenCalled();
  });

  it("uses the committed hydrated credential without reading or mirroring persisted settings", async () => {
    mocks.readFile.mockResolvedValue(JSON.stringify(settings({ profiles: [profile({ apiKey: "", apiKeyRef: "keys/p1.key" })] })));

    await expect(testProviderConnection("p1", "selected-model")).resolves.toMatchObject({ ok: true, modelId: "selected-model" });

    expect(mocks.readCommitted).toHaveBeenCalledOnce();
    expect(mocks.readFile).not.toHaveBeenCalled();
    expect(mocks.writeFile).not.toHaveBeenCalled();
  });

  it("rejects ambiguous duplicate profile and model targets before constructing a provider", async () => {
    committed = settings({ profiles: [profile(), profile()] });
    await expect(testProviderConnection("p1", "selected-model")).resolves.toEqual({ ok: false, code: "noProfile" });
    committed = settings({ profiles: [profile({ models: [
      { id: "selected-model", source: "manual" },
      { id: "selected-model", source: "manual" },
    ] })] });
    await expect(testProviderConnection("p1", "selected-model")).resolves.toEqual({ ok: false, code: "noModel" });
    expect(mocks.resolve).not.toHaveBeenCalled();
  });

  it("rejects a missing model, a blank model, and the local mock without constructing a provider", async () => {
    for (const modelId of ["missing-model", " ", "mock"]) {
      await expect(testProviderConnection("p1", modelId)).resolves.toEqual({ ok: false, code: "noModel" });
    }
    expect(mocks.resolve).not.toHaveBeenCalled();
  });

  it("rejects a missing credential rather than using a provider environment fallback", async () => {
    committed = settings({ profiles: [profile({ apiKey: "  " })] });

    await expect(testProviderConnection("p1", "selected-model")).resolves.toEqual({ ok: false, code: "noKey" });
    expect(mocks.resolve).not.toHaveBeenCalled();
  });

  it("resolves the selected target independently of the active model without mutating or persisting settings", async () => {
    const saved = committed;

    await expect(testProviderConnection("p1", "selected-model")).resolves.toMatchObject({ ok: true, modelId: "selected-model" });

    expect(mocks.resolve).toHaveBeenCalledOnce();
    const snapshot = mocks.resolve.mock.calls[0]?.[1];
    expect(snapshot?.profiles).toMatchObject(saved.profiles);
    expect(snapshot?.activeProfileId).toBe("p1");
    expect(snapshot?.activeModel).toBe("selected-model");
    expect(snapshot).not.toBe(saved);
    expect(saved.activeModel).toBe("active-model");
    expect(mocks.readFile).not.toHaveBeenCalled();
    expect(mocks.writeFile).not.toHaveBeenCalled();
  });
});

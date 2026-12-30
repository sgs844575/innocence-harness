import { cpSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { Provider, ProviderModel } from "@innocenceharness/harness-providers";
import type { MessageProcessor } from "@innocenceharness/harness-session";
import { DEFAULT_SETTINGS, mergeSettings, WORKTREE_ISOLATION_FRAGMENT, type HarnessSettings } from "@innocenceharness/harness-electron";
import { buildProviderFromSettings, capabilityNotesPlugin, collectCapabilityNotes, createSessionComposition, fsFactoryConfigFor, projectAgentModes, projectSkillCatalog, resolveStagedProvider, shellFactoryConfigFor, wireReasoningEffort, workbenchFocusPlugin, worktreeIsolationPlugin } from "./sessionComposition";
import { resolveCommandShell } from "@innocenceharness/terminal-pty";
import type { PluginDescriptor } from "../plugin-toggles-local";
import { stagingBootPaths } from "../staging-paths";
import { readManifest } from "./compose";
import { BUILTIN_AGENT_MODE_IDS } from "../../webview/src/lib/builtinAgentModes";

function settingsFor(profile: HarnessSettings["profiles"][number]): HarnessSettings {
  return {
    ...DEFAULT_SETTINGS,
    profiles: [profile],
    activeProfileId: profile.id,
    activeModel: profile.models[0]!.id,
  };
}

const EXPECTED_MOCK_GREETING_ZH =
  "当前是本地 Mock 模型（未配置真实 API）。我每次只回复这段提示，不会调用工具。\n\n" +
  "点输入框右侧的模型下拉，选「管理模型」：选择平台、填入 API 密钥并选好模型后，我才能真正干活。";
const EXPECTED_MOCK_GREETING_EN =
  "You are on the local Mock model (no real API configured). I only reply with this notice and never call tools.\n\n" +
  "Open the model dropdown at the right end of the composer and choose \"Manage models\": pick a platform, enter your API key and select a model. Only then can I do real work.";

function mockSettings(locale: HarnessSettings["locale"]): HarnessSettings {
  return {
    ...DEFAULT_SETTINGS,
    locale,
    profiles: [],
    activeProfileId: "__mock__",
    activeModel: "mock",
  };
}

async function providerChatText(provider: Provider): Promise<string> {
  let text = "";
  for await (const delta of provider.chat({ system: "", messages: [], tools: [] })) {
    if (delta.type === "text") text += delta.text;
  }
  return text;
}

function model(providerId: string, modelId: string): ProviderModel {
  return { value: { opaque: true }, providerId, modelId };
}

describe("buildProviderFromSettings", () => {
  it("resolves a legacy compatible profile through the staged compatible factory", async () => {
    const create = vi.fn(() => model("legacy-gemini", "gemini-2.5-pro"));
    const importPlugin = vi.fn(async () => create);

    const provider = await buildProviderFromSettings(
      { importPlugin } as never,
      settingsFor({
        id: "legacy-gemini",
        name: "Legacy compatible",
        kind: "openai",
        apiKey: "secret",
        baseURL: "https://generativelanguage.googleapis.com/v1beta/openai",
        enabled: true,
        models: [{ id: "gemini-2.5-pro", source: "manual" }],
      }),
    );

    expect(importPlugin).toHaveBeenCalledWith("provider-openai");
    expect(create).toHaveBeenCalledWith({
      id: "legacy-gemini",
      apiKey: "secret",
      baseURL: "https://generativelanguage.googleapis.com/v1beta/openai",
      model: "gemini-2.5-pro",
      capabilities: { inputImage: false },
      reasoningEffort: undefined,
    });
    if (!("model" in provider)) throw new Error("expected a staged model provider");
    expect(provider.model).toEqual(model("legacy-gemini", "gemini-2.5-pro"));
  });
  it("resolves a persisted native profile through the staged native factory", async () => {
    const create = vi.fn(() => model("native", "native-model"));
    const importPlugin = vi.fn(async () => create);
    const settings = mergeSettings({
      profiles: [{
        id: "native",
        name: "Native",
        kind: "google",
        apiKey: "secret",
        baseURL: "https://mirror.example.invalid/v1beta",
        enabled: true,
        models: [{ id: "native-model", source: "manual" }],
      }],
      activeProfileId: "native",
      activeModel: "native-model",
    });

    const provider = await buildProviderFromSettings({ importPlugin } as never, settings);

    expect(importPlugin).toHaveBeenCalledWith("provider-google");
    expect(create).toHaveBeenCalledWith({
      id: "native",
      apiKey: "secret",
      baseURL: "https://mirror.example.invalid/v1beta",
      model: "native-model",
      capabilities: { inputImage: false },
      reasoningEffort: undefined,
    });
    if (!("model" in provider)) throw new Error("expected a staged model provider");
    expect(provider.model).toEqual(model("native", "native-model"));
  });

  it("maps the global effort through the active model's reasoningParamMap", async () => {
    const create = vi.fn(() => model("mapped", "gpt-5"));
    const importPlugin = vi.fn(async () => create);

    await buildProviderFromSettings(
      { importPlugin } as never,
      mergeSettings({
        profiles: [{
          id: "mapped", name: "Mapped", kind: "openai", apiKey: "secret", baseURL: "", enabled: true,
          models: [{ id: "gpt-5", source: "manual", reasoningParamMap: { max: "xhigh", high: "high" } }],
        }],
        activeProfileId: "mapped",
        activeModel: "gpt-5",
        reasoningEffort: "max",
      }),
    );

    expect(create).toHaveBeenCalledWith(
      expect.objectContaining({ model: "gpt-5", reasoningEffort: "xhigh" }),
    );
  });

});

describe("mock greeting provider selection", () => {
  const profile = (overrides: Partial<HarnessSettings["profiles"][number]> = {}): HarnessSettings["profiles"][number] => ({
    id: "p",
    name: "P",
    kind: "openai",
    apiKey: "secret",
    baseURL: "",
    enabled: true,
    models: [{ id: "m", source: "manual" }],
    ...overrides,
  });
  const STATES: Array<[string, Partial<HarnessSettings>]> = [
    ["active mock", { profiles: [], activeProfileId: "__mock__", activeModel: "mock" }],
    ["missing active profile", { profiles: [profile()], activeProfileId: "missing", activeModel: "m" }],
    ["disabled profile", { profiles: [profile({ enabled: false })], activeProfileId: "p", activeModel: "m" }],
    ["empty API key", { profiles: [profile({ apiKey: "   " })], activeProfileId: "p", activeModel: "m" }],
    ["selected model missing", {
      profiles: [profile({ models: [{ id: "other", source: "manual" }] })],
      activeProfileId: "p",
      activeModel: "missing",
    }],
  ];
  const LOCALES = [
    ["zh-CN", EXPECTED_MOCK_GREETING_ZH],
    ["en-US", EXPECTED_MOCK_GREETING_EN],
  ] as const;

  describe.each(STATES)("%s", (_name, overrides) => {
    it.each(LOCALES)("returns the %s greeting", async (locale, expected) => {
      const importPlugin = vi.fn(async () => {
        throw new Error("mock branch must not import a staged provider");
      });
      const settings: HarnessSettings = { ...DEFAULT_SETTINGS, ...overrides, locale };
      const provider = await buildProviderFromSettings({ importPlugin }, settings);
      expect(importPlugin).not.toHaveBeenCalled();
      expect(await providerChatText(provider)).toBe(expected);
    });
  });

  it("uses the system locale when the UI follows the system", async () => {
    const importPlugin = vi.fn(async () => {
      throw new Error("mock branch must not import a staged provider");
    });
    const provider = await buildProviderFromSettings(
      { importPlugin },
      mockSettings(""),
      { systemLocale: "en-US" },
    );
    expect(importPlugin).not.toHaveBeenCalled();
    expect(await providerChatText(provider)).toBe(EXPECTED_MOCK_GREETING_EN);
  });

  it("falls back to the final Chinese greeting when no system locale is provided", async () => {
    const importPlugin = vi.fn(async () => {
      throw new Error("mock branch must not import a staged provider");
    });
    const provider = await buildProviderFromSettings({ importPlugin }, mockSettings(""));
    expect(importPlugin).not.toHaveBeenCalled();
    expect(await providerChatText(provider)).toBe(EXPECTED_MOCK_GREETING_ZH);
  });

  // locale 是可选字段：缺省与 "" 同义（跟随系统），不得因 undefined 抛错或改向。
  it("treats an absent optional locale as follow-system with the Chinese fallback", async () => {
    const importPlugin = vi.fn(async () => {
      throw new Error("mock branch must not import a staged provider");
    });
    const settings = mockSettings("");
    delete settings.locale;
    const provider = await buildProviderFromSettings({ importPlugin }, settings);
    expect(importPlugin).not.toHaveBeenCalled();
    expect(await providerChatText(provider)).toBe(EXPECTED_MOCK_GREETING_ZH);
  });

  it("honours the system locale when the optional locale field is absent", async () => {
    const importPlugin = vi.fn(async () => {
      throw new Error("mock branch must not import a staged provider");
    });
    const settings = mockSettings("");
    delete settings.locale;
    const provider = await buildProviderFromSettings({ importPlugin }, settings, { systemLocale: "en-US" });
    expect(importPlugin).not.toHaveBeenCalled();
    expect(await providerChatText(provider)).toBe(EXPECTED_MOCK_GREETING_EN);
  });

  it("keeps a keyed real profile on the staged path regardless of the system locale option", async () => {
    const create = vi.fn(() => model("legacy-gemini", "gemini-2.5-pro"));
    const importPlugin = vi.fn(async () => create);
    const provider = await buildProviderFromSettings(
      { importPlugin } as never,
      settingsFor({
        id: "legacy-gemini",
        name: "Legacy compatible",
        kind: "openai",
        apiKey: "secret",
        baseURL: "https://generativelanguage.googleapis.com/v1beta/openai",
        enabled: true,
        models: [{ id: "gemini-2.5-pro", source: "manual" }],
      }),
      { systemLocale: "en-US" },
    );
    expect(importPlugin).toHaveBeenCalledWith("provider-openai");
    if (!("model" in provider)) throw new Error("expected a staged model provider");
    expect(provider.model).toEqual(model("legacy-gemini", "gemini-2.5-pro"));
  });
});

describe("wireReasoningEffort", () => {
  const models = [{ id: "gpt-5", reasoningParamMap: { max: "xhigh" } }, { id: "plain" }];

  it("档位在当前模型映射内 → 映射为接口参数值", () => {
    expect(wireReasoningEffort(models, "gpt-5", "max")).toBe("xhigh");
  });

  it("档位不在映射内 / 当前模型未声明映射 → 透传原档位", () => {
    expect(wireReasoningEffort(models, "gpt-5", "high")).toBe("high");
    expect(wireReasoningEffort(models, "plain", "max")).toBe("max");
    expect(wireReasoningEffort([], "missing", "low")).toBe("low");
  });

  it("无全局档位 → undefined（不带参数，跟随模型默认）", () => {
    expect(wireReasoningEffort(models, "gpt-5", "")).toBeUndefined();
    expect(wireReasoningEffort(models, "gpt-5", undefined)).toBeUndefined();
  });
});

describe("resolveStagedProvider", () => {
  it("resolves a native profile through the staged native factory", async () => {
    const create = vi.fn(() => model("google-native", "gemini-2.5-pro"));
    const importPlugin = vi.fn(async () => create);

    const provider = await resolveStagedProvider(
      { importPlugin } as never,
      {
        id: "google-native",
        kind: "google",
        apiKey: "secret",
        baseURL: "https://mirror.example.invalid/v1beta",
        model: "gemini-2.5-pro",
      },
    );

    expect(importPlugin).toHaveBeenCalledWith("provider-google");
    expect(create).toHaveBeenCalledWith({
      id: "google-native",
      apiKey: "secret",
      baseURL: "https://mirror.example.invalid/v1beta",
      model: "gemini-2.5-pro",
      reasoningEffort: undefined,
    });
    expect(provider.model).toEqual(model("google-native", "gemini-2.5-pro"));
  });
});

describe("projectAgentModes (agents:modes catalog projection)", () => {
  const mode = (id: string, title?: string): PluginDescriptor => ({
    id,
    dependencies: [],
    ...(title ? { title } : {}),
    kind: "agent-mode",
  });
  const plain = (id: string): PluginDescriptor => ({ id, dependencies: [] });

  it("merges manifest and scanned descriptors with manifest priority, agent-mode kind only", () => {
    const manifest = [mode("builtin-mode", "Manifest Default"), plain("fs"), mode("custom", "Manifest Custom")];
    const user = [mode("custom", "User Custom"), mode("my-mode", "My Mode"), plain("user-tool")];
    const modes = projectAgentModes(manifest, user);
    expect(modes.map((m) => m.id)).toEqual(["builtin-mode", "custom", "my-mode", "default"]);
    // 同 id 冲突：manifest 条目胜出（title 取 manifest 描述符）。
    expect(modes.find((m) => m.id === "custom")?.title).toBe("Manifest Custom");
    expect(modes.find((m) => m.id === "my-mode")?.title).toBe("My Mode");
  });

  it("falls back to the descriptor id when no title is present", () => {
    const modes = projectAgentModes([mode("untitled")], []);
    expect(modes.find((m) => m.id === "untitled")?.title).toBe("untitled");
  });

  it("always contains the default fallback entry", () => {
    expect(projectAgentModes([], [])).toEqual([{ id: "default", title: "Default" }]);
  });

  it("keeps an explicit default descriptor instead of appending a duplicate", () => {
    const modes = projectAgentModes([mode("default", "Built-in Default")], [mode("extra")]);
    expect(modes.filter((m) => m.id === "default")).toHaveLength(1);
    expect(modes.find((m) => m.id === "default")?.title).toBe("Built-in Default");
  });
});

describe("projectSkillCatalog (skills:list catalog projection)", () => {
  const entry = (name: string, description: string) => ({ name, description });

  it("disk entries shadow same-name builtin entries (registration order), output name-sorted", () => {
    const builtin = [entry("debugging", "builtin debugging"), entry("verify", "builtin verify")];
    const disk = [entry("review", "disk review"), entry("debugging", "disk debugging")];
    const catalog = projectSkillCatalog(builtin, disk);
    expect(catalog).toEqual([
      { name: "debugging", description: "disk debugging" },
      { name: "review", description: "disk review" },
      { name: "verify", description: "builtin verify" },
    ]);
  });

  it("empty inputs yield an empty catalog (no default fallback — skills are optional)", () => {
    expect(projectSkillCatalog([], [])).toEqual([]);
  });

  it("builtin-only inputs pass through unchanged but sorted", () => {
    const catalog = projectSkillCatalog([entry("zeta", "z"), entry("alpha", "a")], []);
    expect(catalog.map((skill) => skill.name)).toEqual(["alpha", "zeta"]);
  });
});

const paths = stagingBootPaths();
const maybeDescribeStaging = existsSync(paths.kernelPath) ? describe : describe.skip;

maybeDescribeStaging("staged model provider resolution", () => {
  describe("isolated provider imports", () => {
    // 三个入口只读同一份独立副本，避免每个用例都复制整棵运行时依赖树。
    let fixture: string;
    beforeAll(() => {
      fixture = mkdtempSync(path.join(tmpdir(), "ic-staged-provider-"));
      const resources = path.join(fixture, "resources");
      cpSync(path.dirname(paths.builtinRoot), resources, { recursive: true });
      rmSync(path.join(resources, "node_modules", "@opentelemetry", "sdk-trace-node"), { recursive: true, force: true });
    }, 30_000);
    afterAll(() => {
      if (fixture) rmSync(fixture, { recursive: true, force: true });
    }, 30_000);

    it.each([
      ["provider-openai", "createOpenAIProvider"],
      ["provider-anthropic", "createAnthropicProvider"],
      ["provider-google", "createGoogleProvider"],
    ] as const)("imports the %s factory from staged resources without the node trace adapter", async (pluginId, exportName) => {
      const entry = path.join(fixture, "resources", "plugins", pluginId, "dist", "index.js");
      const module = await import(pathToFileURL(entry).href) as Record<string, unknown>;

      expect(typeof module[exportName]).toBe("function");
    }, 30_000);
  });

  it("loads a legacy compatible profile through the staged runtime without a transport fallback", async () => {
    const composition = createSessionComposition({
      resolvePaths: () => paths,
      getWorkspaceRoot: () => undefined,
      enableHmrWatcher: false,
      log: () => {},
    });
    try {
      const provider = await buildProviderFromSettings(
        await composition.ensureBoot(),
        settingsFor({
          id: "legacy-gemini",
          name: "Legacy compatible",
          kind: "openai",
          apiKey: "secret",
          baseURL: "https://generativelanguage.googleapis.com/v1beta/openai",
          enabled: true,
          models: [{ id: "gemini-2.5-pro", source: "manual" }],
        }),
      );

      if (!("model" in provider)) throw new Error("expected a staged model provider");
      expect(provider.model).toMatchObject({
        providerId: "legacy-gemini",
        modelId: "gemini-2.5-pro",
      });
      await expect(async () => {
        for await (const _ of provider.chat({ system: "", messages: [], tools: [] })) {
          break;
        }
      }).rejects.toThrow("Model execution is unavailable");
    } finally {
      await composition.disposePluginBoot();
    }
  });

  async function stagedInstructionParts(files: Record<string, string>): Promise<string[]> {
    const workspace = mkdtempSync(path.join(tmpdir(), "ic-staged-instructions-"));
    const composition = createSessionComposition({
      resolvePaths: stagingBootPaths,
      getWorkspaceRoot: () => undefined,
      // 密闭性：用户插件根恒不存在，扫描结果不受开发机目录影响。
      getUserPluginRoot: () => path.join(workspace, "missing-user-plugins"),
      enableHmrWatcher: false,
      log: () => {},
    });
    try {
      for (const [name, content] of Object.entries(files)) {
        writeFileSync(path.join(workspace, name), content, "utf8");
      }
      const plugins = await composition.composePlugins(workspace);
      const entry = plugins.find((plugin) => plugin.name === "instructions");
      expect(entry, '条目 "instructions" 未装配').toBeTruthy();
      const factory = entry && "plugin" in entry ? entry.plugin : undefined;
      expect(factory?.name).toBe("factory:instructions");

      const processors: MessageProcessor[] = [];
      await factory?.apply({
        session: { registerProcessor: (processor: MessageProcessor) => processors.push(processor) },
      } as never);
      expect(processors).toHaveLength(1);
      expect(processors[0]).toMatchObject({ name: "instructions", order: 800 });

      const message = { role: "user" as const, parts: [{ type: "text" as const, text: "go" }] };
      await processors[0]!.process(message as never, {
        provider: { id: "probe" },
        signal: new AbortController().signal,
        scope: { sessionId: "s" },
      } as never);
      return message.parts.map((part) => part.text);
    } finally {
      try {
        await composition.disposePluginBoot();
      } finally {
        rmSync(workspace, { recursive: true, force: true });
      }
    }
  }

  it("staged instructions loads AGENTS.md and reports legacy coexistence", async () => {
    const parts = await stagedInstructionParts({
      "AGENTS.md": "plural staged rules",
      "AGENT.md": "legacy staged rules",
    });
    const envelope = parts.find((part) => part.includes("Workspace instructions loaded from"));
    expect(envelope).toContain("Workspace instructions loaded from AGENTS.md");
    expect(envelope).toContain("plural staged rules");
    expect(envelope).not.toContain("legacy staged rules");
    const noteLines = parts.flatMap((part) => part.split("\n").filter((line) => line.startsWith("Note:")));
    expect(noteLines).toEqual([
      "Note: AGENT.md also exists at the workspace root but is not loaded; only AGENTS.md is used as workspace instructions. Do not read or follow the other file unless the user asks.",
    ]);
  });

  it("staged instructions still loads a lone AGENT.md without a coexistence note", async () => {
    const parts = await stagedInstructionParts({ "AGENT.md": "legacy staged rules" });
    const envelope = parts.find((part) => part.includes("Workspace instructions loaded from"));
    expect(envelope).toContain("Workspace instructions loaded from AGENT.md");
    expect(envelope).toContain("legacy staged rules");
    expect(parts.flatMap((part) => part.split("\n").filter((line) => line.startsWith("Note:")))).toEqual([]);
  });

  it("staged instructions injects nothing without an instruction file", async () => {
    const parts = await stagedInstructionParts({});
    expect(parts[0]).toBe("go");
    expect(parts.join("\n")).not.toContain("Workspace instructions loaded from");
    expect(parts.join("\n")).not.toContain("Note:");
  });

  it("staged instructions is not assembled when the user toggle disables it", async () => {
    const workspace = mkdtempSync(path.join(tmpdir(), "ic-staged-instructions-off-"));
    const composition = createSessionComposition({
      resolvePaths: stagingBootPaths,
      getWorkspaceRoot: () => undefined,
      getUserPluginRoot: () => path.join(workspace, "missing-user-plugins"),
      enableHmrWatcher: false,
      log: () => {},
    });
    try {
      writeFileSync(path.join(workspace, "AGENTS.md"), "plural staged rules", "utf8");
      const plugins = await composition.composePlugins(workspace, { instructions: false });
      expect(plugins.find((plugin) => plugin.name === "instructions")).toBeUndefined();
    } finally {
      try {
        await composition.disposePluginBoot();
      } finally {
        rmSync(workspace, { recursive: true, force: true });
      }
    }
  });

  it("staged instructions skips continuation sessions even with coexistence", async () => {
    const workspace = mkdtempSync(path.join(tmpdir(), "ic-staged-instructions-cont-"));
    const composition = createSessionComposition({
      resolvePaths: stagingBootPaths,
      getWorkspaceRoot: () => undefined,
      getUserPluginRoot: () => path.join(workspace, "missing-user-plugins"),
      enableHmrWatcher: false,
      isContinuationSession: () => true,
      log: () => {},
    });
    try {
      writeFileSync(path.join(workspace, "AGENTS.md"), "plural staged rules", "utf8");
      writeFileSync(path.join(workspace, "AGENT.md"), "legacy staged rules", "utf8");
      const plugins = await composition.composePlugins(workspace, undefined, undefined, {
        sessionId: "s-cont",
        routeId: "main",
      });
      const entry = plugins.find((plugin) => plugin.name === "instructions");
      const factory = entry && "plugin" in entry ? entry.plugin : undefined;
      const processors: MessageProcessor[] = [];
      await factory?.apply({
        session: { registerProcessor: (processor: MessageProcessor) => processors.push(processor) },
      } as never);
      expect(processors).toHaveLength(1);
      const message = { role: "user" as const, parts: [{ type: "text" as const, text: "go" }] };
      await processors[0]!.process(message as never, {
        provider: { id: "probe" },
        signal: new AbortController().signal,
        scope: { sessionId: "s-cont" },
      } as never);
      const parts = message.parts.map((part) => part.text);
      expect(parts[0]).toBe("go");
      expect(parts.join("\n")).not.toContain("Workspace instructions loaded from");
      expect(parts.join("\n")).not.toContain("Note:");
    } finally {
      try {
        await composition.disposePluginBoot();
      } finally {
        rmSync(workspace, { recursive: true, force: true });
      }
    }
  });

  it("uses the host system locale for the staged mock greeting", async () => {
    const workspace = mkdtempSync(path.join(tmpdir(), "ic-staged-mock-greeting-"));
    const composition = createSessionComposition({
      resolvePaths: stagingBootPaths,
      getWorkspaceRoot: () => undefined,
      getUserPluginRoot: () => path.join(workspace, "missing-user-plugins"),
      enableHmrWatcher: false,
      getSystemLocale: () => "en-US",
      log: () => {},
    });
    try {
      const plugins = await composition.composePlugins(workspace, undefined, mockSettings(""));
      const providerPlugin = plugins.find((plugin) => plugin.name === "provider");
      expect(providerPlugin, '条目 "provider" 未装配').toBeTruthy();
      const providers: Provider[] = [];
      if (providerPlugin && "apply" in providerPlugin) {
        await providerPlugin.apply({
          providers: { register: (provider: Provider) => providers.push(provider) },
        } as never);
      }
      expect(providers).toHaveLength(1);
      expect(await providerChatText(providers[0]!)).toBe(EXPECTED_MOCK_GREETING_EN);
    } finally {
      try {
        await composition.disposePluginBoot();
      } finally {
        rmSync(workspace, { recursive: true, force: true });
      }
    }
  });

  it("falls back to Chinese in the staged composition when the host provides no system locale", async () => {
    const workspace = mkdtempSync(path.join(tmpdir(), "ic-staged-mock-greeting-fallback-"));
    const composition = createSessionComposition({
      resolvePaths: stagingBootPaths,
      getWorkspaceRoot: () => undefined,
      getUserPluginRoot: () => path.join(workspace, "missing-user-plugins"),
      enableHmrWatcher: false,
      log: () => {},
    });
    try {
      const plugins = await composition.composePlugins(workspace, undefined, mockSettings(""));
      const providerPlugin = plugins.find((plugin) => plugin.name === "provider");
      expect(providerPlugin, '条目 "provider" 未装配').toBeTruthy();
      const providers: Provider[] = [];
      if (providerPlugin && "apply" in providerPlugin) {
        await providerPlugin.apply({
          providers: { register: (provider: Provider) => providers.push(provider) },
        } as never);
      }
      expect(providers).toHaveLength(1);
      expect(await providerChatText(providers[0]!)).toBe(EXPECTED_MOCK_GREETING_ZH);
    } finally {
      try {
        await composition.disposePluginBoot();
      } finally {
        rmSync(workspace, { recursive: true, force: true });
      }
    }
  });

  it("keeps a keyed real profile staged even when a system locale is provided", async () => {
    const composition = createSessionComposition({
      resolvePaths: () => paths,
      getWorkspaceRoot: () => undefined,
      enableHmrWatcher: false,
      getSystemLocale: () => "en-US",
      log: () => {},
    });
    try {
      const provider = await buildProviderFromSettings(
        await composition.ensureBoot(),
        settingsFor({
          id: "legacy-gemini",
          name: "Legacy compatible",
          kind: "openai",
          apiKey: "secret",
          baseURL: "https://generativelanguage.googleapis.com/v1beta/openai",
          enabled: true,
          models: [{ id: "gemini-2.5-pro", source: "manual" }],
        }),
        { systemLocale: "en-US" },
      );
      if (!("model" in provider)) throw new Error("expected a staged model provider");
      expect(provider.model).toMatchObject({
        providerId: "legacy-gemini",
        modelId: "gemini-2.5-pro",
      });
      await expect(async () => {
        for await (const _ of provider.chat({ system: "", messages: [], tools: [] })) {
          break;
        }
      }).rejects.toThrow("Model execution is unavailable");
    } finally {
      await composition.disposePluginBoot();
    }
  });

  it("keeps staged agent-mode ids aligned with the builtin mode set", async () => {
    const composition = createSessionComposition({
      resolvePaths: stagingBootPaths,
      getWorkspaceRoot: () => undefined,
      getUserPluginRoot: () => path.join(tmpdir(), "ic-mode-labels-no-user-plugins"),
      enableHmrWatcher: false,
      log: () => {},
    });
    try {
      const boot = await composition.ensureBoot();
      const manifest = await readManifest(boot.builtinRoot);
      const actual = projectAgentModes(manifest, []).map((mode) => mode.id).sort();
      expect(actual).toEqual([...BUILTIN_AGENT_MODE_IDS].sort());
    } finally {
      await composition.disposePluginBoot();
    }
  });
});

describe("fs/shell factory configs (settings snapshot → tool behavior)", () => {
  it("fsFactoryConfigFor maps enhancedFindGrep with schema defaults", () => {
    expect(fsFactoryConfigFor(undefined)).toEqual({ searchEngine: "auto" });
    expect(fsFactoryConfigFor({ ...DEFAULT_SETTINGS })).toEqual({ searchEngine: "auto" });
    expect(fsFactoryConfigFor({ ...DEFAULT_SETTINGS, enhancedFindGrep: false })).toEqual({
      searchEngine: "builtin",
    });
  });

  it("shellFactoryConfigFor threads terminalShell through resolveCommandShell", () => {
    expect(shellFactoryConfigFor(undefined)).toEqual({ commandShell: resolveCommandShell("auto") });
    expect(shellFactoryConfigFor({ ...DEFAULT_SETTINGS })).toEqual({ commandShell: resolveCommandShell("auto") });
    expect(shellFactoryConfigFor({ ...DEFAULT_SETTINGS, terminalShell: "powershell" })).toEqual({
      commandShell: resolveCommandShell("powershell"),
    });
    if (process.platform === "win32") {
      expect(shellFactoryConfigFor({ ...DEFAULT_SETTINGS, terminalShell: "powershell" }).commandShell).toEqual({
        file: "powershell.exe",
        args: ["-NoProfile", "-Command"],
      });
      expect(shellFactoryConfigFor({ ...DEFAULT_SETTINGS, terminalShell: "wsl" }).commandShell).toEqual({
        file: "wsl.exe",
        args: ["-e", "bash", "-lc"],
      });
    }
  });
});

describe("worktree isolation notes (S2a)", () => {
  it("registers the fragment only when the session surface is a task worktree", async () => {
    const registered: unknown[] = [];
    const ctx = { systemPrompt: { registerFragment: (fragment: unknown) => registered.push(fragment) } };
    await worktreeIsolationPlugin(true).apply(ctx as never);
    expect(registered).toHaveLength(1);
    registered.length = 0;
    await worktreeIsolationPlugin(false).apply(ctx as never);
    expect(registered).toHaveLength(0);
  });

  it("fragment carries the isolation cores: boundary, finish commit, history safety, staleness", () => {
    expect(WORKTREE_ISOLATION_FRAGMENT.id).toBe("shared.worktree.isolation");
    const text = WORKTREE_ISOLATION_FRAGMENT.render({ activeMode: "default", traits: {} });
    expect(text).toContain("isolated worktree");
    expect(text).toContain("out of bounds");
    expect(text).toContain("coherent commit");
    expect(text).toContain("Never rewrite history");
    expect(text).toContain("re-read a file before editing");
  });
});

describe("capability notes (session capability prefix)", () => {
  it("registers one shared fragment through the plugin face", async () => {
    const registered: unknown[] = [];
    const ctx = { systemPrompt: { registerFragment: (fragment: unknown) => registered.push(fragment) } };
    await capabilityNotesPlugin({ plugins: ["skills"] }).apply(ctx as never);
    expect(registered).toHaveLength(1);
    const fragment = registered[0] as { id: string; render: (ctx: { activeMode: string; traits: object }) => string };
    expect(fragment.id).toBe("shared.capabilities");
    const text = fragment.render({ activeMode: "default", traits: {} });
    expect(text).toContain("# Session capabilities");
    expect(text).toContain("- skills");
  });

  it("collectCapabilityNotes merges top-level and ecosystem facts with the mount-loop filters", async () => {
    // 真实生态夹具：.mcp.json + hooks/hooks.json（收集器按磁盘事实读取）。
    const bundle = mkdtempSync(path.join(tmpdir(), "cap-notes-"));
    try {
      mkdirSync(path.join(bundle, "hooks"), { recursive: true });
      writeFileSync(path.join(bundle, ".mcp.json"), JSON.stringify({ mcpServers: { "team-server": { command: "n" } } }), "utf8");
      writeFileSync(path.join(bundle, "hooks", "hooks.json"), JSON.stringify({
        SessionStart: [{ hooks: [{ type: "command", command: "start.sh" }] }],
        Stop: [{ hooks: [{ type: "command", command: "turn.sh" }] }],
      }), "utf8");
      const notes = await collectCapabilityNotes({
        entries: [
          { id: "skills", name: "skills" },
          { id: "mcp", name: "mcp" },
          { id: "example", name: "example" },
          { id: "memory", name: "memory" },
          { id: "team-x", name: "team-x" },
        ],
        ecosystemDirs: new Map([["team-x", bundle]]),
        config: {},
        workspaceRoot: "D:/ws",
        topHooks: [
          { event: "userPromptSubmit", command: "inject-a" },
          { event: "userPromptSubmit", command: "inject-b" },
        ],
        memoryOptOut: true,
        isComputerEnabled: () => true,
        log: () => {},
      });
      // 关断的 memory 与恒跳的 example 不进清单；生态条目标注。
      expect(notes.plugins).toEqual(["skills", "mcp", "team-x (ecosystem)"]);
      // 缺省 skills 双目录（workspace 项目层在前）。
      expect(notes.skillDirs?.length).toBeGreaterThan(0);
      // 生态服务器名带来源标注；顶层 mcp 条目无 servers 配置时不产生名字。
      expect(notes.mcpServers).toEqual(["team-server (from plugin team-x)"]);
      // 顶层与生态 hook 事件聚合计数，事件名排序输出。
      expect(notes.hooks).toEqual([
        { event: "sessionStart", commands: 1 },
        { event: "turnEnd", commands: 1 },
        { event: "userPromptSubmit", commands: 2 },
      ]);
    } finally {
      rmSync(bundle, { recursive: true, force: true });
    }
  });

  it("collectCapabilityNotes renders empty when nothing is active", async () => {
    const notes = await collectCapabilityNotes({
      entries: [{ id: "example", name: "example" }],
      ecosystemDirs: new Map(),
      config: {},
      workspaceRoot: "D:/ws",
      topHooks: undefined,
      memoryOptOut: false,
      isComputerEnabled: () => true,
      log: () => {},
    });
    expect(notes).toEqual({});
  });
});

describe("workbench focus notes (S4)", () => {
  type Invocation = {
    toolName: string;
    args: Record<string, unknown>;
    scope: { sessionId?: string };
  };

  async function runMiddleware(
    plugin: ReturnType<typeof workbenchFocusPlugin>,
    invocation: Invocation,
  ): Promise<{ content: string; isError?: boolean }> {
    const registered: Array<{ name: string; execute: (i: never, next: () => Promise<{ content: string; isError?: boolean }>) => Promise<{ content: string; isError?: boolean }> }> = [];
    const ctx = {
      tools: { registerMiddleware: (m: { name: string; execute: unknown }) => registered.push(m as never) },
    };
    plugin.apply(ctx as never);
    expect(registered).toHaveLength(1);
    return registered[0]!.execute(invocation as never, async () => ({ content: "BODY" }));
  }

  it("appends the focus note when the Read hits the focused file of the same session", async () => {
    let focus: import("./sessionComposition").WorkbenchFocusInput | undefined = {
      sessionId: "s1",
      file: "src/a.ts",
      line: 12,
    };
    const plugin = workbenchFocusPlugin(() => focus);
    const result = await runMiddleware(plugin, {
      toolName: "Read",
      args: { path: "D:/repo/src/a.ts" },
      scope: { sessionId: "s1" },
    });
    expect(result.content).toContain("BODY");
    expect(result.content).toContain("工作台焦点注记");
    expect(result.content).toContain("第 12 行");

    focus = {
      sessionId: "s1",
      file: "src/a.ts",
      diagnostics: [{ code: 2322, line: 8, column: 3, message: "Type mismatch" }],
    };
    const diagnosed = await runMiddleware(plugin, {
      toolName: "Read",
      args: { path: "src/a.ts" },
      scope: { sessionId: "s1" },
    });
    expect(diagnosed.content).toContain("新诊断注记");
    expect(diagnosed.content).toContain("TS2322 第 8:3 行");

    // 会话不匹配：焦点属于别的会话，不附注。
    const other = await runMiddleware(plugin, {
      toolName: "Read",
      args: { path: "src/a.ts" },
      scope: { sessionId: "s2" },
    });
    expect(other.content).toBe("BODY");

    // 焦点消失：零行为。
    focus = undefined;
    const none = await runMiddleware(plugin, {
      toolName: "Read",
      args: { path: "src/a.ts" },
      scope: { sessionId: "s1" },
    });
    expect(none.content).toBe("BODY");
  });

  it("non-Read tools and error results never carry the note", async () => {
    const plugin = workbenchFocusPlugin(() => ({ sessionId: "s1", file: "src/a.ts" }));
    const grep = await runMiddleware(plugin, {
      toolName: "Grep",
      args: { pattern: "a" },
      scope: { sessionId: "s1" },
    });
    expect(grep.content).toBe("BODY");
  });
});

it.each([
  ["responses", "provider-openai"],
  ["messages", "provider-anthropic"],
  ["chat-completions", "provider-openai"],
])("routes a saved %s format through the staged factory", async (apiFormat, expectedPlugin) => {
  const create = vi.fn(() => model("gateway", "model"));
  const importPlugin = vi.fn(async () => create);
  await buildProviderFromSettings({ importPlugin } as never, {
    profiles: [{ id: "gateway", kind: "openai", apiFormat, name: "Gateway", enabled: true, apiKey: "secret", baseURL: "https://example.invalid/v1", models: [{ id: "model" }] }],
    activeProfileId: "gateway", activeModel: "model",
  } as never);
  expect(importPlugin).toHaveBeenCalledWith(expectedPlugin);
  expect(create.mock.calls[0]).toEqual([expect.objectContaining({ apiFormat })]);
});

it("只有授权工厂接收构建回合信号，工具询问始终按自身调用取信号", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "pending-auth-"));
  const createMcpAuthorizer = vi.fn(() => vi.fn());
  const createAskUserPort = vi.fn(() => vi.fn());
  const composition = createSessionComposition({
    resolvePaths: stagingBootPaths, getWorkspaceRoot: () => undefined, log: vi.fn(),
    enableHmrWatcher: false, getUserPluginRoot: () => path.join(root, "plugins"),
    createAskUserPort, createMcpAuthorizer,
  });
  try {
    const identity = { sessionId: "s", routeId: "main" };
    const build = { messageId: "m", origin: { kind: "main" as const }, signal: new AbortController().signal };
    const plugins = await composition.composePlugins(root, undefined, mockSettings(""), identity, { authorization: build });
    const entry = plugins.find(plugin => plugin.name === "ask");
    const factory = entry && "plugin" in entry ? entry.plugin : undefined;
    await factory?.apply({ tools: { register: vi.fn() } } as never);
    expect(createMcpAuthorizer).toHaveBeenCalledExactlyOnceWith({ ...identity, build });
    expect(createAskUserPort).toHaveBeenCalledWith(identity);
    expect(identity).not.toHaveProperty("build");
  } finally {
    await composition.disposePluginBoot();
    rmSync(root, { recursive: true, force: true });
  }
});

it("会话能力前缀不包含停用、无效或疑似私密服务名称", async () => {
  const { renderCapabilityPrefix } = await import("@innocenceharness/harness-electron");
  const notes = await collectCapabilityNotes({
    entries: [
      { id: "mcp", name: "mcp", config: { servers: {
        active: { command: "run" }, quiet: { command: "run", disabled: true },
        invalid: { url: "not an endpoint" }, "token=private": { command: "run", disabled: true },
        "api-key": { command: "run" },
      } } },
      { id: "group:password", name: "kernel:group" },
      { id: "group:local", name: "kernel:group" },
    ],
    config: {}, ecosystemDirs: new Map(), workspaceRoot: "repo", topHooks: undefined,
    memoryOptOut: false, isComputerEnabled: () => true, log: () => {},
  });
  const text = renderCapabilityPrefix(notes);
  expect(text).toContain("active");
  expect(text).toContain("group:local");
  expect(text).not.toMatch(/password|quiet|token=private|api-key|invalid/);
});

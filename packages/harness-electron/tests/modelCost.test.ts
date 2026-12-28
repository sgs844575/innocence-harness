import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import {
  DEFAULT_SETTINGS,
  estimateSessionCost,
  mergeSettings,
  type HarnessSettings,
  type ModelInfo,
  type ProviderProfile,
} from "../src";
import type { ChatCompletionMetadata, ChatMessage } from "../../../src/shared/ipc";
import type { ProviderModel } from "@innocenceharness/harness-providers";

function model(id: string, prices: Partial<Pick<ModelInfo, "priceInput" | "priceCachedInput" | "priceOutput">> = {}): ModelInfo {
  return { id, source: "manual", ...prices };
}

function profile(id: string, models: ModelInfo[], overrides: Partial<ProviderProfile> = {}): ProviderProfile {
  return {
    id,
    name: `Profile ${id}`,
    kind: "openai",
    apiKey: "secret",
    baseURL: "https://gateway.example.invalid/v1",
    enabled: true,
    models,
    ...overrides,
  };
}

function settings(profiles: ProviderProfile[]): HarnessSettings {
  return {
    ...DEFAULT_SETTINGS,
    profiles,
    activeProfileId: profiles[0]?.id ?? "__mock__",
    activeModel: profiles[0]?.models[0]?.id ?? "mock",
  };
}

function pricesOf(configured: HarnessSettings): ProviderProfile[] {
  return configured.profiles;
}

function assistant(
  id: string,
  completion?: Partial<ChatCompletionMetadata>,
  overrides: Partial<ChatMessage> = {},
): ChatMessage {
  return {
    id,
    role: "assistant",
    parts: [{ type: "text", text: `Reply ${id}` }],
    createdAt: 1,
    ...(completion ? { completion: { finishReason: "stop", aborted: false, ...completion } } : {}),
    ...overrides,
  };
}

function fixtureUsage(inputTokens = 500, cachedInputTokens = 250, outputTokens = 100) {
  return { inputTokens, cachedInputTokens, outputTokens };
}

describe("按模型请求的用量完整性计价", () => {
  const prices = [profile("p", [model("m", { priceInput: 4, priceCachedInput: 1, priceOutput: 10 })])];
  const identity = { providerId: "p", modelId: "m" };

  it("整轮用量完整才进入总价，缺失分步仍保留已知用量", () => {
    const usage = fixtureUsage(1000, 500, 200);
    const cost = estimateSessionCost([
      assistant("complete", { ...identity, usage }),
      assistant("partial", { ...identity, usage: fixtureUsage(), usageIncomplete: true }),
      assistant("zero", { ...identity, usage: { inputTokens: 0, outputTokens: 0 }, usageIncomplete: false }),
      assistant("fork"),
    ], prices);
    expect(cost).toMatchObject({ amount: 0.0045, pricedTurns: 2, totalTurns: 3 });
    expect(cost.turns[0]).toMatchObject({ status: "priced", amount: 0.0045 });
    expect(cost.turns[1]).toEqual({
      messageId: "partial", ...identity, ...fixtureUsage(), status: "unavailable", editable: true,
    });
    expect(cost.turns[2]).toMatchObject({ status: "priced", amount: 0 });
  });

  it("分步缺失时优先标记用量不可用，只有完整用量才提示缺价", () => {
    const usage = { inputTokens: 500, outputTokens: 100 };
    const cost = estimateSessionCost([
      assistant("partial", { ...identity, usage, usageIncomplete: true }),
      assistant("full", { ...identity, usage }),
    ], [profile("p", [model("m")])]);
    expect(cost.turns.map((turn) => turn.status)).toEqual(["unavailable", "unpriced"]);
    expect(cost).not.toHaveProperty("amount");
  });

  it.each([null, 0, "", "false", {}])("无效的完整性标记不能被当作已完整 %#", (flag) => {
    const completion = { ...identity, usage: fixtureUsage(), usageIncomplete: flag as unknown as boolean };
    const cost = estimateSessionCost([assistant("malformed", completion)], prices);
    expect(cost.turns[0]).toMatchObject({ status: "unavailable", ...fixtureUsage() });
    expect(cost.pricedTurns).toBe(0);
    expect(cost).not.toHaveProperty("amount");
  });
});

describe("public model prices", () => {
  it("exposes all three per-million price fields on the package ModelInfo contract", () => {
    const priced: ModelInfo = {
      id: "priced-model",
      source: "manual",
      priceInput: 4,
      priceCachedInput: 1,
      priceOutput: 10,
    };
    const keys: Array<keyof Pick<ModelInfo, "priceInput" | "priceCachedInput" | "priceOutput">> = [
      "priceInput",
      "priceCachedInput",
      "priceOutput",
    ];
    const optional: Pick<ModelInfo, "priceInput" | "priceCachedInput" | "priceOutput"> = {};

    expect(priced.priceInput).toBe(4);
    expect(priced.priceCachedInput).toBe(1);
    expect(priced.priceOutput).toBe(10);
    expect(optional.priceInput).toBeUndefined();
    expect(keys).toHaveLength(3);
  });
});

describe("mergeSettings model prices", () => {
  it("round-trips fractional and zero prices without treating zero as missing", () => {
    const models = [
      model("rates", { priceInput: 4, priceCachedInput: 1, priceOutput: 10 }),
      model("free", { priceInput: 0, priceCachedInput: 0, priceOutput: 0 }),
      model("fractional", { priceInput: 0.000001, priceCachedInput: 0.5, priceOutput: 0.000003 }),
    ];
    const input = settings([profile("provider", models)]);

    const normalized = mergeSettings(input);

    expect(normalized.profiles[0]?.models).toEqual(models);
    expect(mergeSettings(JSON.parse(JSON.stringify(normalized)))).toEqual(normalized);
  });

  it("preserves an explicitly cleared price while retaining the other rates", () => {
    const input = settings([profile("provider", [
      model("mixed", { priceInput: 4, priceCachedInput: 1, priceOutput: 10 }),
    ])]);
    const saved = mergeSettings(input);
    const mixed = saved.profiles[0]!.models[0]!;
    delete mixed.priceOutput;
    mixed.dirty = true;

    const reloaded = mergeSettings(JSON.parse(JSON.stringify(saved)));

    expect(reloaded.profiles[0]!.models[0]).toEqual({
      id: "mixed",
      source: "manual",
      priceInput: 4,
      priceCachedInput: 1,
      dirty: true,
    });
    expect(reloaded.profiles[0]!.models[0]).not.toHaveProperty("priceOutput");
  });

  it.each([-1, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, "4", null])(
    "drops an invalid individual price %s without dropping valid sibling prices",
    (invalid) => {
      const input = {
        profiles: [{
          ...profile("provider", [model("mixed")]),
          models: [{
            id: "mixed",
            source: "manual",
            priceInput: invalid,
            priceCachedInput: 0,
            priceOutput: 10,
          }],
        }],
      };

      const normalized = mergeSettings(input);
      const prices = normalized.profiles[0]!.models[0]!;

      expect(prices).not.toHaveProperty("priceInput");
      expect(prices.priceCachedInput).toBe(0);
      expect(prices.priceOutput).toBe(10);
    },
  );

  it("leaves missing prices unset on legacy string models and old model objects", () => {
    const normalized = mergeSettings({
      profiles: [
        profile("legacy", ["mystery-model"] as unknown as ModelInfo[]),
        profile("old", [{ id: "old-model", source: "manual", dirty: true }]),
      ],
    });

    for (const entry of normalized.profiles.flatMap((item) => item.models)) {
      expect(entry).not.toHaveProperty("priceInput");
      expect(entry).not.toHaveProperty("priceCachedInput");
      expect(entry).not.toHaveProperty("priceOutput");
    }
    expect(normalized.profiles[0]!.models[0]).toEqual({ id: "mystery-model", source: "manual" });
    expect(normalized.profiles[1]!.models[0]).toMatchObject({ dirty: true });
  });

  it("keeps edited prices and their zero values when settings are normalized repeatedly", () => {
    const input = settings([profile("provider", [
      model("edited", { priceInput: 0, priceCachedInput: 0.25, priceOutput: 0 }),
    ])]);
    const once = mergeSettings(input);
    const edited = once.profiles[0]!.models[0]!;
    edited.priceCachedInput = 0;
    edited.priceOutput = 0.125;
    edited.dirty = true;

    const reloaded = mergeSettings(JSON.parse(JSON.stringify(once)));

    expect(reloaded.profiles[0]!.models[0]).toEqual({
      id: "edited",
      source: "manual",
      priceInput: 0,
      priceCachedInput: 0,
      priceOutput: 0.125,
      dirty: true,
    });
  });
});

describe("estimateSessionCost identity and turn selection", () => {
  it("is exported from the package entry point", () => {
    expect(typeof estimateSessionCost).toBe("function");
  });

  it("has no host or Electron imports in its implementation", () => {
    const source = readFileSync(new URL("../src/modelCost.ts", import.meta.url), "utf8");

    expect(source).not.toMatch(/from\s+["'][^"']*(?:src\/shared|src\/main|src\/preload|src\/webview|electron)[^"']*["']/);
    expect(source).not.toMatch(/import\s*\(\s*["'][^"']*(?:src\/shared|src\/main|src\/preload|src\/webview|electron)[^"']*["']/);
  });

  it("accepts shared readonly ChatMessage input and a provider-model-shaped profile", () => {
    const providerModel: Pick<ProviderModel, "providerId" | "modelId"> = {
      providerId: "profile-a",
      modelId: "model-a",
    };
    const profiles = settings([profile(providerModel.providerId, [
      model(providerModel.modelId, { priceInput: 4, priceCachedInput: 1, priceOutput: 10 }),
    ])]);
    const messages: readonly ChatMessage[] = [
      assistant("turn-a", {
        providerId: providerModel.providerId,
        modelId: providerModel.modelId,
        usage: fixtureUsage(),
      }),
    ];

    expect(estimateSessionCost(messages, pricesOf(profiles))).toMatchObject({ pricedTurns: 1, totalTurns: 1, amount: 0.00225 });
  });

  it("prices the exact 500/250/100 fixture with cache-inclusive input", () => {
    const profiles = settings([profile("provider-a", [
      model("model-a", { priceInput: 4, priceCachedInput: 1, priceOutput: 10 }),
    ])]);
    const messages = [assistant("turn-a", {
      providerId: "provider-a",
      modelId: "model-a",
      usage: fixtureUsage(),
    })];

    expect(estimateSessionCost(messages, pricesOf(profiles))).toEqual({
      turns: [{
        messageId: "turn-a",
        providerId: "provider-a",
        modelId: "model-a",
        inputTokens: 500,
        cachedInputTokens: 250,
        outputTokens: 100,
        status: "priced",
        amount: 0.00225,
        editable: true,
      }],
      pricedTurns: 1,
      totalTurns: 1,
      amount: 0.00225,
    });
  });

  it("returns an empty estimate with no amount when there are no finished assistant turns", () => {
    const userMessage: ChatMessage = { id: "user", role: "user", parts: [{ type: "text", text: "Hello" }], createdAt: 1 };
    expect(estimateSessionCost([
      userMessage,
      assistant("active"),
      assistant("fork-copy"),
    ], pricesOf(settings([profile("provider", [model("model", { priceInput: 4, priceCachedInput: 1, priceOutput: 10 })])])))).toEqual({
      turns: [],
      pricedTurns: 0,
      totalTurns: 0,
    });
  });

  it("excludes active and fork-copied assistant messages instead of double-counting their usage", () => {
    const profiles = settings([profile("provider-a", [
      model("model-a", { priceInput: 4, priceCachedInput: 1, priceOutput: 10 }),
    ])]);
    const messages = [
      assistant("finished", {
        providerId: "provider-a",
        modelId: "model-a",
        usage: fixtureUsage(),
      }),
      assistant("active", {
        providerId: "provider-a",
        modelId: "model-a",
        usage: fixtureUsage(5000, 5000, 5000),
      }, { streaming: true }),
      assistant("fork-copy"),
    ];

    expect(estimateSessionCost(messages, pricesOf(profiles))).toMatchObject({
      turns: [{ messageId: "finished", amount: 0.00225 }],
      pricedTurns: 1,
      totalTurns: 1,
      amount: 0.00225,
    });
  });

  it("counts completed aborted or error turns but not unfinished assistant stubs", () => {
    const profiles = settings([profile("provider-a", [
      model("model-a", { priceInput: 4, priceCachedInput: 1, priceOutput: 10 }),
    ])]);
    const completion = { providerId: "provider-a", modelId: "model-a", usage: fixtureUsage() };
    const messages = [
      assistant("stopped", { ...completion, finishReason: "aborted", aborted: true }),
      assistant("failed", { ...completion, finishReason: "error" }),
      assistant("stub"),
    ];

    expect(estimateSessionCost(messages, pricesOf(profiles))).toMatchObject({
      turns: [
        { messageId: "stopped", status: "priced" },
        { messageId: "failed", status: "priced" },
      ],
      pricedTurns: 2,
      totalTurns: 2,
      amount: 0.0045,
    });
  });

  it("prices each turn by its recorded provider and model across a model switch", () => {
    const profiles = settings([
      profile("provider-a", [model("model-a", { priceInput: 4, priceCachedInput: 1, priceOutput: 10 })]),
      profile("provider-b", [model("model-b", { priceInput: 2, priceCachedInput: 0.5, priceOutput: 6 })]),
    ]);
    const messages = [
      assistant("turn-a", { providerId: "provider-a", modelId: "model-a", usage: fixtureUsage() }),
      assistant("turn-b", { providerId: "provider-b", modelId: "model-b", usage: fixtureUsage() }),
    ];

    const estimate = estimateSessionCost(messages, pricesOf(profiles));

    expect(estimate.turns).toMatchObject([
      { messageId: "turn-a", amount: 0.00225, status: "priced" },
      { messageId: "turn-b", amount: 0.001225, status: "priced" },
    ]);
    expect(estimate.amount).toBeCloseTo(0.003475, 12);
    expect(estimate.pricedTurns).toBe(2);
    expect(estimate.totalTurns).toBe(2);
  });

  it("uses the recorded historical model rather than the currently active model", () => {
    const profiles = settings([
      profile("provider-a", [
        model("old-model", { priceInput: 4, priceCachedInput: 1, priceOutput: 10 }),
        model("new-model", { priceInput: 99, priceCachedInput: 99, priceOutput: 99 }),
      ]),
    ]);
    const messages = [assistant("turn-old", {
      providerId: "provider-a",
      modelId: "old-model",
      usage: fixtureUsage(),
    })];

    expect(estimateSessionCost(messages, pricesOf(profiles))).toMatchObject({
      turns: [{ messageId: "turn-old", modelId: "old-model", amount: 0.00225 }],
      amount: 0.00225,
    });
  });

  it("keeps same-named models from different profiles on their own prices", () => {
    const profiles = settings([
      profile("provider-a", [model("shared-model", { priceInput: 4, priceCachedInput: 1, priceOutput: 10 })], {
        name: "Same profile name",
      }),
      profile("provider-b", [model("shared-model", { priceInput: 2, priceCachedInput: 0.5, priceOutput: 6 })], {
        name: "Same profile name",
      }),
    ]);
    const messages = [
      assistant("turn-a", { providerId: "provider-a", modelId: "shared-model", usage: fixtureUsage() }),
      assistant("turn-b", { providerId: "provider-b", modelId: "shared-model", usage: fixtureUsage() }),
    ];

    const estimate = estimateSessionCost(messages, pricesOf(profiles));

    expect(estimate.turns).toMatchObject([
      { providerId: "provider-a", amount: 0.00225, editable: true },
      { providerId: "provider-b", amount: 0.001225, editable: true },
    ]);
    expect(estimate.amount).toBeCloseTo(0.003475, 12);
  });

  it("reports missing provider or model identity as unavailable without active-model fallback", () => {
    const profiles = settings([profile("provider-a", [
      model("model-a", { priceInput: 4, priceCachedInput: 1, priceOutput: 10 }),
    ])]);
    const messages = [
      assistant("no-provider", { modelId: "model-a", usage: fixtureUsage() }),
      assistant("no-model", { providerId: "provider-a", usage: fixtureUsage() }),
      assistant("no-identity", { usage: fixtureUsage() }),
    ];

    expect(estimateSessionCost(messages, pricesOf(profiles))).toEqual({
      turns: [
        {
          messageId: "no-provider",
          modelId: "model-a",
          inputTokens: 500,
          cachedInputTokens: 250,
          outputTokens: 100,
          status: "unavailable",
        },
        {
          messageId: "no-model",
          providerId: "provider-a",
          inputTokens: 500,
          cachedInputTokens: 250,
          outputTokens: 100,
          status: "unavailable",
        },
        {
          messageId: "no-identity",
          inputTokens: 500,
          cachedInputTokens: 250,
          outputTokens: 100,
          status: "unavailable",
        },
      ],
      pricedTurns: 0,
      totalTurns: 3,
    });
  });

  it("treats blank identity fields as missing rather than profile names or fallback identities", () => {
    const profiles = settings([profile("provider-a", [
      model("model-a", { priceInput: 4, priceCachedInput: 1, priceOutput: 10 }),
    ])]);
    const messages = [assistant("blank-provider", {
      providerId: " ",
      modelId: "model-a",
      usage: fixtureUsage(),
    })];

    expect(estimateSessionCost(messages, pricesOf(profiles)).turns[0]).toMatchObject({ status: "unavailable" });
  });

  it("reports removed or unknown identities as unavailable without borrowing another model's price", () => {
    const profiles = settings([profile("provider-a", [
      model("model-a", { priceInput: 4, priceCachedInput: 1, priceOutput: 10 }),
    ])]);
    const messages = [
      assistant("removed-provider", { providerId: "removed-provider", modelId: "model-a", usage: fixtureUsage() }),
      assistant("removed-model", { providerId: "provider-a", modelId: "removed-model", usage: fixtureUsage() }),
    ];

    expect(estimateSessionCost(messages, pricesOf(profiles))).toEqual({
      turns: [
        {
          messageId: "removed-provider",
          providerId: "removed-provider",
          modelId: "model-a",
          inputTokens: 500,
          cachedInputTokens: 250,
          outputTokens: 100,
          status: "unavailable",
        },
        {
          messageId: "removed-model",
          providerId: "provider-a",
          modelId: "removed-model",
          inputTokens: 500,
          cachedInputTokens: 250,
          outputTokens: 100,
          status: "unavailable",
        },
      ],
      pricedTurns: 0,
      totalTurns: 2,
    });
  });

  it("does not resolve provider identity by profile display name or provider kind", () => {
    const profiles = settings([profile("provider-a", [
      model("model-a", { priceInput: 4, priceCachedInput: 1, priceOutput: 10 }),
    ], { name: "Shared gateway", kind: "anthropic" })]);
    const messages = [
      assistant("display-name", { providerId: "Shared gateway", modelId: "model-a", usage: fixtureUsage() }),
      assistant("provider-kind", { providerId: "anthropic", modelId: "model-a", usage: fixtureUsage() }),
    ];

    expect(estimateSessionCost(messages, pricesOf(profiles)).turns.map((turn) => ({
      messageId: turn.messageId,
      status: turn.status,
      ...(turn.editable !== undefined ? { editable: turn.editable } : {}),
    }))).toEqual([
      { messageId: "display-name", status: "unavailable" },
      { messageId: "provider-kind", status: "unavailable" },
    ]);
  });

  it("marks ambiguous duplicate model or profile identities unavailable and not editable", () => {
    const rates = { priceInput: 4, priceCachedInput: 1, priceOutput: 10 };
    const profiles = settings([
      profile("provider-a", [model("model-a", rates)]),
      profile("provider-a", [model("model-a", rates)], { name: "Duplicate profile" }),
    ]);
    const duplicateProfiles = estimateSessionCost([
      assistant("turn-a", { providerId: "provider-a", modelId: "model-a", usage: fixtureUsage() }),
    ], pricesOf(profiles));
    expect(duplicateProfiles.turns[0]).toMatchObject({ status: "unavailable" });
    expect(duplicateProfiles.turns[0]).not.toHaveProperty("editable");

    const duplicateModels = settings([profile("provider-a", [model("model-a", rates), model("model-a", rates)])]);
    const result = estimateSessionCost([
      assistant("turn-a", { providerId: "provider-a", modelId: "model-a", usage: fixtureUsage() }),
    ], pricesOf(duplicateModels));
    expect(result.turns[0]).toMatchObject({ status: "unavailable" });
    expect(result.turns[0]).not.toHaveProperty("editable");
  });

  it("retains known usage and marks a known model with no rates unpriced and editable", () => {
    const profiles = settings([profile("provider-a", [model("model-a")])]);
    const result = estimateSessionCost([
      assistant("turn-a", { providerId: "provider-a", modelId: "model-a", usage: fixtureUsage() }),
    ], pricesOf(profiles));

    expect(result.turns[0]).toEqual({
      messageId: "turn-a",
      providerId: "provider-a",
      modelId: "model-a",
      inputTokens: 500,
      cachedInputTokens: 250,
      outputTokens: 100,
      status: "unpriced",
      editable: true,
    });
    expect(result).not.toHaveProperty("amount");
  });

  it("reports turns with missing usage as unavailable and omits unknown token counts", () => {
    const profiles = settings([profile("provider-a", [
      model("model-a", { priceInput: 4, priceCachedInput: 1, priceOutput: 10 }),
    ])]);
    const result = estimateSessionCost([
      assistant("no-usage", { providerId: "provider-a", modelId: "model-a" }),
      assistant("empty-usage", { providerId: "provider-a", modelId: "model-a", usage: {} }),
      assistant("partial-usage", { providerId: "provider-a", modelId: "model-a", usage: { inputTokens: 500 } }),
    ], pricesOf(profiles));

    expect(result).toEqual({
      turns: [
        { messageId: "no-usage", providerId: "provider-a", modelId: "model-a", status: "unavailable", editable: true },
        { messageId: "empty-usage", providerId: "provider-a", modelId: "model-a", status: "unavailable", editable: true },
        {
          messageId: "partial-usage",
          providerId: "provider-a",
          modelId: "model-a",
          inputTokens: 500,
          status: "unavailable",
          editable: true,
        },
      ],
      pricedTurns: 0,
      totalTurns: 3,
    });
  });

  it("reports invalid usage counters as unavailable instead of pricing negative or non-finite values", () => {
    const profiles = settings([profile("provider-a", [
      model("model-a", { priceInput: 4, priceCachedInput: 1, priceOutput: 10 }),
    ])]);
    const result = estimateSessionCost([
      assistant("negative", { providerId: "provider-a", modelId: "model-a", usage: fixtureUsage(-1, 0, 100) }),
      assistant("non-finite", { providerId: "provider-a", modelId: "model-a", usage: fixtureUsage(500, 0, Number.POSITIVE_INFINITY) }),
    ], pricesOf(profiles));

    expect(result).toMatchObject({
      turns: [
        { messageId: "negative", status: "unavailable" },
        { messageId: "non-finite", status: "unavailable" },
      ],
      pricedTurns: 0,
      totalTurns: 2,
    });
    expect(result).not.toHaveProperty("amount");
  });
});

describe("estimateSessionCost pricing and partial totals", () => {
  it("reports fractional or unsafe token counts as unavailable", () => {
    const profiles = settings([profile("provider-a", [
      model("model-a", { priceInput: 4, priceCachedInput: 1, priceOutput: 10 }),
    ])]);
    const result = estimateSessionCost([
      assistant("fractional", { providerId: "provider-a", modelId: "model-a", usage: fixtureUsage(500.5, 250, 100) }),
      assistant("fractional-cache", { providerId: "provider-a", modelId: "model-a", usage: fixtureUsage(500, 250.5, 100) }),
      assistant("unsafe", { providerId: "provider-a", modelId: "model-a", usage: fixtureUsage(Number.MAX_SAFE_INTEGER + 1, 0, 100) }),
    ], pricesOf(profiles));

    expect(result).toMatchObject({
      turns: [
        { messageId: "fractional", status: "unavailable" },
        { messageId: "fractional-cache", status: "unavailable" },
        { messageId: "unsafe", status: "unavailable" },
      ],
      pricedTurns: 0,
      totalTurns: 3,
    });
    expect(result).not.toHaveProperty("amount");
  });

  it("reports invalid cached input counts as unavailable", () => {
    const profiles = settings([profile("provider-a", [
      model("model-a", { priceInput: 4, priceCachedInput: 1, priceOutput: 10 }),
    ])]);
    const result = estimateSessionCost([
      assistant("negative-cache", { providerId: "provider-a", modelId: "model-a", usage: fixtureUsage(500, -1, 100) }),
      assistant("fractional-cache", { providerId: "provider-a", modelId: "model-a", usage: fixtureUsage(500, 250.5, 100) }),
      assistant("non-finite-cache", { providerId: "provider-a", modelId: "model-a", usage: fixtureUsage(500, Number.NaN, 100) }),
    ], pricesOf(profiles));

    expect(result).toMatchObject({
      turns: [
        { messageId: "negative-cache", status: "unavailable" },
        { messageId: "fractional-cache", status: "unavailable" },
        { messageId: "non-finite-cache", status: "unavailable" },
      ],
      pricedTurns: 0,
      totalTurns: 3,
    });
    expect(result).not.toHaveProperty("amount");
  });

  it("prices a turn with no cached input at the ordinary input rate", () => {
    const profiles = settings([profile("provider-a", [
      model("model-a", { priceInput: 4, priceCachedInput: 1, priceOutput: 10 }),
    ])]);
    const result = estimateSessionCost([
      assistant("no-cache", { providerId: "provider-a", modelId: "model-a", usage: fixtureUsage(500, 0, 100) }),
    ], pricesOf(profiles));

    expect(result.turns[0]).toMatchObject({
      inputTokens: 500,
      cachedInputTokens: 0,
      outputTokens: 100,
      status: "priced",
      amount: 0.003,
    });
    expect(result.amount).toBe(0.003);
  });

  it("prices an omitted cache counter as zero cached input", () => {
    const profiles = settings([profile("provider-a", [
      model("model-a", { priceInput: 4, priceCachedInput: 1, priceOutput: 10 }),
    ])]);
    const result = estimateSessionCost([
      assistant("omitted-cache", { providerId: "provider-a", modelId: "model-a", usage: { inputTokens: 500, outputTokens: 100 } }),
    ], pricesOf(profiles));

    expect(result.turns[0]).toMatchObject({ status: "priced", amount: 0.003, editable: true });
    expect(result.turns[0]).not.toHaveProperty("cachedInputTokens");
    expect(result.amount).toBe(0.003);
  });

  it("prices a fully cached input without charging any ordinary input tokens", () => {
    const profiles = settings([profile("provider-a", [
      model("model-a", { priceInput: 4, priceCachedInput: 1, priceOutput: 10 }),
    ])]);
    const result = estimateSessionCost([
      assistant("all-cached", { providerId: "provider-a", modelId: "model-a", usage: fixtureUsage(500, 500, 100) }),
    ], pricesOf(profiles));

    expect(result.turns[0]).toMatchObject({ status: "priced", amount: 0.0015 });
    expect(result.amount).toBe(0.0015);
  });

  it.each(["priceInput", "priceCachedInput", "priceOutput"] as const)(
    "marks a turn unpriced when %s is missing and keeps it out of the total",
    (missing) => {
      const rates = { priceInput: 4, priceCachedInput: 1, priceOutput: 10 };
      delete rates[missing];
      const profiles = settings([profile("provider-a", [model("model-a", rates)])]);
      const result = estimateSessionCost([
        assistant("turn-a", { providerId: "provider-a", modelId: "model-a", usage: fixtureUsage() }),
      ], pricesOf(profiles));

      expect(result).toEqual({
        turns: [{
          messageId: "turn-a",
          providerId: "provider-a",
          modelId: "model-a",
          inputTokens: 500,
          cachedInputTokens: 250,
          outputTokens: 100,
          status: "unpriced",
          editable: true,
        }],
        pricedTurns: 0,
        totalTurns: 1,
      });
    },
  );

  it("prices a fully cached input without an ordinary input price", () => {
    const profiles = settings([profile("provider-a", [
      model("model-a", { priceCachedInput: 1, priceOutput: 10 }),
    ])]);
    const result = estimateSessionCost([
      assistant("all-cached", { providerId: "provider-a", modelId: "model-a", usage: fixtureUsage(500, 500, 100) }),
    ], pricesOf(profiles));

    expect(result.turns[0]).toMatchObject({ status: "priced", amount: 0.0015, editable: true });
    expect(result.amount).toBe(0.0015);
  });

  it("allows missing input and cached prices when their corresponding usage is zero", () => {
    const profiles = settings([profile("provider-a", [
      model("model-a", { priceOutput: 10 }),
    ])]);
    const result = estimateSessionCost([
      assistant("output-only", { providerId: "provider-a", modelId: "model-a", usage: fixtureUsage(0, 0, 100) }),
    ], pricesOf(profiles));

    expect(result).toMatchObject({
      turns: [{ status: "priced", amount: 0.001, editable: true }],
      pricedTurns: 1,
      totalTurns: 1,
      amount: 0.001,
    });
  });

  it("allows a missing output price when output usage is zero", () => {
    const profiles = settings([profile("provider-a", [
      model("model-a", { priceInput: 4, priceCachedInput: 1 }),
    ])]);
    const result = estimateSessionCost([
      assistant("no-output", { providerId: "provider-a", modelId: "model-a", usage: fixtureUsage(500, 250, 0) }),
    ], pricesOf(profiles));

    expect(result).toMatchObject({
      turns: [{ status: "priced", amount: 0.00125, editable: true }],
      amount: 0.00125,
    });
  });

  it("allows a missing cache price when cached input usage is zero", () => {
    const profiles = settings([profile("provider-a", [
      model("model-a", { priceInput: 4, priceOutput: 10 }),
    ])]);
    const result = estimateSessionCost([
      assistant("no-cache", { providerId: "provider-a", modelId: "model-a", usage: fixtureUsage(500, 0, 100) }),
    ], pricesOf(profiles));

    expect(result).toMatchObject({
      turns: [{ status: "priced", amount: 0.003, editable: true }],
      amount: 0.003,
    });
  });

  it("does not allow a missing cache price when only part of the input was cached", () => {
    const profiles = settings([profile("provider-a", [
      model("model-a", { priceInput: 4, priceOutput: 10 }),
    ])]);
    const result = estimateSessionCost([
      assistant("partial-cache", { providerId: "provider-a", modelId: "model-a", usage: fixtureUsage() }),
    ], pricesOf(profiles));

    expect(result.turns[0]).toMatchObject({ status: "unpriced", editable: true });
    expect(result.turns[0]).not.toHaveProperty("amount");
    expect(result).not.toHaveProperty("amount");
  });

  it("prices explicitly free models at zero and includes them in priced totals", () => {
    const profiles = settings([profile("provider-a", [
      model("free", { priceInput: 0, priceCachedInput: 0, priceOutput: 0 }),
    ])]);
    const result = estimateSessionCost([
      assistant("free-turn", { providerId: "provider-a", modelId: "free", usage: fixtureUsage() }),
    ], pricesOf(profiles));

    expect(result).toEqual({
      turns: [{
        messageId: "free-turn",
        providerId: "provider-a",
        modelId: "free",
        inputTokens: 500,
        cachedInputTokens: 250,
        outputTokens: 100,
        status: "priced",
        amount: 0,
        editable: true,
      }],
      pricedTurns: 1,
      totalTurns: 1,
      amount: 0,
    });
  });

  it("includes a zero-cost priced turn in a mixed partial total", () => {
    const profiles = settings([profile("provider-a", [
      model("paid", { priceInput: 4, priceCachedInput: 1, priceOutput: 10 }),
      model("free", { priceInput: 0, priceCachedInput: 0, priceOutput: 0 }),
      model("unpriced", { priceInput: 4 }),
    ])]);
    const result = estimateSessionCost([
      assistant("paid-turn", { providerId: "provider-a", modelId: "paid", usage: fixtureUsage() }),
      assistant("free-turn", { providerId: "provider-a", modelId: "free", usage: fixtureUsage() }),
      assistant("unpriced-turn", { providerId: "provider-a", modelId: "unpriced", usage: fixtureUsage() }),
      assistant("unavailable-turn", { providerId: "removed", modelId: "paid", usage: fixtureUsage() }),
    ], pricesOf(profiles));

    expect(result.turns.map((turn) => turn.status)).toEqual(["priced", "priced", "unpriced", "unavailable"]);
    expect(result).toMatchObject({ pricedTurns: 2, totalTurns: 4, amount: 0.00225 });
    expect(result.turns[1]).toMatchObject({ amount: 0, editable: true });
  });

  it("omits the aggregate amount when no turn is priced", () => {
    const profiles = settings([profile("provider-a", [model("unpriced")])]);
    const result = estimateSessionCost([
      assistant("unpriced", { providerId: "provider-a", modelId: "unpriced", usage: fixtureUsage() }),
    ], pricesOf(profiles));

    expect(result).toEqual({
      turns: [{
        messageId: "unpriced",
        providerId: "provider-a",
        modelId: "unpriced",
        inputTokens: 500,
        cachedInputTokens: 250,
        outputTokens: 100,
        status: "unpriced",
        editable: true,
      }],
      pricedTurns: 0,
      totalTurns: 1,
    });
  });

  it("preserves tiny nonzero amounts without rounding them to zero", () => {
    const profiles = settings([profile("provider-a", [
      model("model-a", { priceInput: 0.00000006, priceCachedInput: 0, priceOutput: 0 }),
    ])]);
    const result = estimateSessionCost([
      assistant("tiny-a", { providerId: "provider-a", modelId: "model-a", usage: fixtureUsage(1, 0, 0) }),
      assistant("tiny-b", { providerId: "provider-a", modelId: "model-a", usage: fixtureUsage(2, 0, 0) }),
    ], pricesOf(profiles));

    expect(result.turns[0]?.amount).toBe(6e-14);
    expect(result.turns[1]?.amount).toBe(1.2e-13);
    expect(result.amount).toBe(1.8e-13);
    expect(result.amount).not.toBe(0);
    expect(result.pricedTurns).toBe(2);
  });
});

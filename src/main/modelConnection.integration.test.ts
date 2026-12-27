import { describe, expect, it, vi } from "vitest";
import { decodeTranscript, encodeTurnV2, estimateSessionCost, mergeSettings } from "@innocenceharness/harness-electron";
import { streamOneHarnessStep } from "@innocenceharness/harness-ai-runtime";
import createCompatibleModel from "@innocenceharness/provider-openai";
import { probeModelConnection } from "./modelConnection";
import { buildProviderFromSettings } from "./pluginBoot/sessionComposition";
import { applySettingsPatch } from "./settingsPatchMutation";
import { createSettingsMutationGate } from "./settingsMutationGate";

const settings = () => mergeSettings({
  profiles: [{
    id: "fixture", name: "Local fixture", kind: "openai", apiFormat: "chat-completions",
    apiKey: "fixture-only", baseURL: "https://service.invalid/v1", enabled: true,
    models: [
      { id: "a", source: "manual", priceInput: 4, priceCachedInput: 1, priceOutput: 10 },
      { id: "b", source: "manual", priceInput: 2, priceCachedInput: 0.5, priceOutput: 6 },
    ],
  }],
  activeProfileId: "fixture", activeModel: "a",
});

// 通过正式提供方工厂和运行时解析流，只替换最底层传输，始终离线。
async function modelFor(id: string, fetchImpl: typeof fetch) {
  const provider = await buildProviderFromSettings({
    importPlugin: async () => (config: Parameters<typeof createCompatibleModel>[0]) =>
      createCompatibleModel({ ...config, fetchImpl }),
  }, { ...settings(), activeModel: id });
  if (!("model" in provider)) throw new Error("Expected a configured model");
  return provider.model;
}

function reply() {
  const frames = [
    { choices: [{ index: 0, delta: { role: "assistant", content: "OK" }, finish_reason: null }] },
    { choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: {
      prompt_tokens: 500, prompt_tokens_details: { cached_tokens: 250 }, completion_tokens: 100, total_tokens: 600,
    } },
  ];
  return new Response(frames.map((frame) => `data: ${JSON.stringify(frame)}\n\n`).join("") + "data: [DONE]\n\n", {
    headers: { "content-type": "text/event-stream" },
  });
}

describe("model connection and turn estimates through the configured transport", () => {
  it("sends one isolated probe to the selected model", async () => {
    const send = vi.fn<typeof fetch>(async () => reply());
    const model = await modelFor("b", send);
    expect(await probeModelConnection(model)).toMatchObject({ ok: true, modelId: "b", latencyMs: expect.any(Number) });
    expect(send).toHaveBeenCalledTimes(1);
    const request = JSON.parse(String(send.mock.calls[0][1]?.body));
    expect(request.model).toBe("b");
    expect(request.messages.map((entry: { role: string }) => entry.role)).toEqual(["system", "user"]);
    expect(request.tools ?? []).toEqual([]);
  });

  it.each([[401, "auth"], [404, "modelNotFound"], [503, "unreachable"]] as const)(
    "classifies an opaque %i response without retries or logging service details", async (status, code) => {
      const send = vi.fn<typeof fetch>(async () => Response.json({ error: { message: "private service details" } }, { status }));
      const model = await modelFor("b", send);
      const log = vi.spyOn(console, "error").mockImplementation(() => {});
      try {
        const result = await probeModelConnection(model);
        expect(send).toHaveBeenCalledTimes(1);
        expect(result).toEqual({ ok: false, code });
        expect(log).not.toHaveBeenCalled();
      } finally {
        log.mockRestore();
      }
    },
  );

  it("prices recorded usage after reload and observes committed rate changes without rewriting history", async () => {
    let transcript = "";
    for (const id of ["a", "b"]) {
      const model = await modelFor(id, async () => reply());
      const events = streamOneHarnessStep({
        model, system: "Reply briefly.", tools: [], messages: [{ role: "user", parts: [{ type: "text", text: "Hello" }] }],
      });
      for await (const event of events) {
        if (event.type !== "finish") continue;
        expect(event.metadata).toMatchObject({
          providerId: "fixture", modelId: id, usage: { inputTokens: 500, cachedInputTokens: 250, outputTokens: 100 },
        });
        if (event.metadata.finishReason !== "stop") throw new Error("Expected a normal completion");
        transcript += encodeTurnV2(id, "2026-01-01T00:00:00Z", [
          { role: "user", parts: [{ type: "text", text: "Hello" }] },
          { role: "assistant", parts: [{ type: "text", text: "OK" }] },
        ], { ...event.metadata, finishReason: event.metadata.finishReason, aborted: false });
      }
    }
    const messages = decodeTranscript(transcript).history.map((m, index) => ({ ...m, id: String(index) }));
    const gate = createSettingsMutationGate();
    let committed = settings();
    const estimate = () => gate.read(() => estimateSessionCost(messages, committed.profiles));
    const initial = await estimate();
    expect(initial).toMatchObject({ totalTurns: 2, pricedTurns: 2, turns: [{ amount: 0.00225 }, { amount: 0.001225 }] });
    expect(initial.amount).toBeCloseTo(0.003475, 12);
    const rename = gate.enqueue(async () => {
      committed = applySettingsPatch(committed, { providerProfiles: { updates: [{ id: "fixture", changes: { name: "Updated" } }] } });
    });
    const reprice = gate.enqueue(async () => {
      const modelRates = { profileId: "fixture", modelId: "b", prices: { priceInput: 0, priceCachedInput: 0, priceOutput: 0 } };
      committed = mergeSettings(JSON.parse(JSON.stringify(applySettingsPatch(committed, { modelRates }))));
    });
    const [, , updated] = await Promise.all([rename, reprice, estimate()]);
    expect(updated).toMatchObject({ pricedTurns: 2, amount: 0.00225, turns: [{ amount: 0.00225 }, { amount: 0 }] });
    expect(committed).toMatchObject({ activeModel: "a", profiles: [{ name: "Updated" }] });
  });
});

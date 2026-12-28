import { existsSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import { mergeSettings, type ModelInfo } from "@innocenceharness/harness-electron";
import { streamOneHarnessStep } from "@innocenceharness/harness-ai-runtime";
import type { ApiFormat } from "@innocenceharness/harness-providers";
import compatible from "@innocenceharness/provider-openai";
import messages from "@innocenceharness/provider-anthropic";
import native from "@innocenceharness/provider-google";
import { probeModelConnection } from "./modelConnection";
import { connectionSettingsSnapshot, resolveConnectionTarget } from "./modelConnectionTarget";
import { buildProviderFromSettings } from "./pluginBoot/sessionComposition";
import { applySettingsPatch } from "./settingsPatchMutation";
import { stagingBootPaths } from "./staging-paths";

const formats: ApiFormat[] = ["chat-completions", "responses", "messages", "native-generative"];
const answer = { role: "assistant", content: "OK" };
const usage = { input_tokens: 5, output_tokens: 2 };

function reply(format: ApiFormat) {
  switch (format) {
    case "chat-completions":
      return { id: "test", model: "same", created: 1, choices: [{ index: 0, message: answer, finish_reason: "stop" }],
        usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 } };
    case "messages":
      return { id: "test", type: "message", model: "same", role: "assistant", stop_reason: "end_turn",
        content: [{ type: "text", text: "OK" }], usage };
    case "responses":
      return { id: "test", object: "response", created_at: 1, model: "same", status: "completed",
        output: [{ type: "message", id: "m", status: "completed", role: "assistant",
          content: [{ type: "output_text", text: "OK", annotations: [] }] }], usage: { ...usage, total_tokens: 7 } };
    case "native-generative":
      return { modelVersion: "same", candidates: [{ index: 0, content: { role: "model", parts: [{ text: "OK" }] },
        finishReason: "STOP" }], usageMetadata: { promptTokenCount: 5, candidatesTokenCount: 2, totalTokenCount: 7 } };
  }
}

async function configured(format: ApiFormat, overrides: Partial<ModelInfo> = {}, staged = false) {
  const requests: Record<string, unknown>[] = [];
  const fetchImpl: typeof fetch = async (url, init) => {
    expect(String(url)).toContain("://fixture.invalid/");
    requests.push(JSON.parse(String(init?.body)));
    return Response.json(reply(format));
  };
  const initial = mergeSettings({
    activeProfileId: "active", activeModel: "same", reasoningEffort: "low",
    profiles: ["active", "selected"].map((id) => ({
      id, name: id, kind: "openai", apiFormat: format, baseURL: "https://fixture.invalid/v1", enabled: true,
      apiKey: "fake", models: [{ id: "same", source: "manual", maxOutput: 200, customParameters: { old: true } }],
    })),
  });
  const updated = applySettingsPatch(initial, { modelConfiguration: {
    op: "edit", profileId: "selected", modelId: "same", changes: {
      contextWindow: 16000, maxInput: 12000, maxOutput: 3000, capabilities: ["reasoning", "systemMessage"],
      inputModalities: ["text"], outputModalities: ["text"], reasoningEfforts: ["low", "deep", "off"],
      selectedReasoningEffort: "deep", reasoningParamMap: { deep: "high" },
      ...(format === "messages" ? { reasoningTokenBudget: 1200 } : {}),
      customParameters: { extra: { values: [false, null, 0, "isolated"] } }, ...overrides,
    },
  } });
  const snapshot = mergeSettings(JSON.parse(JSON.stringify(updated)));
  const target = resolveConnectionTarget(snapshot, "selected", "same");
  if (!target.ok) throw new Error("Unexpected connection target");
  const provider = await buildProviderFromSettings({
    importPlugin: async (id) => {
      const source = id === "provider-google" ? native : id === "provider-anthropic" ? messages : compatible;
      const create: typeof source = staged
        ? (await import(pathToFileURL(path.join(stagingBootPaths().builtinRoot, id, "dist", "index.js")).href)).default
        : source;
      return (config: Parameters<typeof compatible>[0]) => create({ ...config, fetchImpl });
    },
  }, connectionSettingsSnapshot(snapshot, target));
  if (!("model" in provider)) throw new Error("Expected a configured model");
  return { requests, model: provider.model, snapshot };
}

describe("保存后连接测试与正常会话的实际请求", () => {
  // 生产工厂来自插件目录，宿主的连接测试和结构化生成各自引用独立运行时。
  const sources = existsSync(stagingBootPaths().kernelPath) ? ["source", "staged"] : ["source"];
  it.each(sources.flatMap((source) => formats.map((format) => ({ source, format }))))(
    "$source $format 正确传递参数、非流式选择和实际接口格式", async ({ source, format }) => {
      const { requests, model, snapshot } = await configured(format, {}, source === "staged");
      expect(model.requestOptions).toMatchObject({ maxInput: 12000, contextWindow: 16000, maxTokens: 3000 });
      expect(model.capabilities).toMatchObject({ streaming: false, tools: false, inputText: true, inputImage: false });
      expect(await probeModelConnection(model)).toMatchObject({ ok: true, modelId: "same" });
      const events = [];
      for await (const event of streamOneHarnessStep({
        model, tools: [], system: "Reply briefly.", maxRetries: 0,
        messages: [{ role: "user", parts: [{ type: "text", text: "Conversation fixture" }] }],
      })) events.push(event);
      expect(events).toContainEqual({ type: "text", text: "OK" });
      expect(events.at(-1)).toMatchObject({ type: "finish", metadata: { providerId: "selected", modelId: "same" } });
      expect(requests).toHaveLength(2);
      expect(JSON.stringify(requests[0])).not.toContain("Conversation fixture");
      expect(JSON.stringify(requests[1])).toContain("Conversation fixture");
      for (const body of requests) {
        expect(body.extra).toEqual({ values: [false, null, 0, "isolated"] });
        expect(body.old).toBeUndefined();
        expect(body.stream).not.toBe(true);
        expect(body.tools ?? []).toEqual([]);
        if (format === "chat-completions") expect(body).toMatchObject({ max_tokens: 3000, reasoning_effort: "high" });
        if (format === "responses") expect(body).toMatchObject({ max_output_tokens: 3000, reasoning: { effort: "high" } });
        if (format === "messages") expect(body).toMatchObject({ max_tokens: 3000, thinking: { budget_tokens: 1200 } });
        if (format === "native-generative") {
          expect(body.generationConfig).toMatchObject({ maxOutputTokens: 3000, thinkingConfig: { thinkingLevel: "high" } });
        }
      }
      expect(snapshot.activeProfileId).toBe("active");
      expect(snapshot.profiles[0].models[0].customParameters).toEqual({ old: true });
    },
  );

  it("超过已声明的输入限制时不发送探测请求", async () => {
    const { requests, model } = await configured("chat-completions", { maxInput: 1 });
    expect(await probeModelConnection(model)).toEqual({ ok: false, code: "unsupported" });
    expect(requests).toEqual([]);
  });

  it("服务标识冲突时禁止将一个服务的参数发送到另一个服务", async () => {
    const { snapshot } = await configured("responses");
    snapshot.profiles[0].enabled = false;
    snapshot.profiles[1].id = snapshot.activeProfileId;
    let loaded = false;
    await expect(buildProviderFromSettings({
      importPlugin: async () => { loaded = true; return compatible; },
    }, snapshot)).rejects.toThrow("Provider selection is ambiguous");
    expect(loaded).toBe(false);
  });
});

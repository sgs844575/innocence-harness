import { APICallError } from "@ai-sdk/provider";
import type { Message } from "@innocenceharness/harness-providers";
import { convertArrayToReadableStream, MockLanguageModelV3 } from "ai/test";
import { describe, expect, it, vi } from "vitest";
import { createModelFactory, streamOneHarnessStep, type HarnessStepEvent } from "../src/index";

const usage = {
  inputTokens: { total: 3, noCache: 3, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 2, text: 1, reasoning: 1 },
};

async function collect<T>(stream: AsyncIterable<T>): Promise<T[]> {
  const events: T[] = [];
  for await (const event of stream) events.push(event);
  return events;
}

describe("streamOneHarnessStep", () => {
  it("makes one provider attempt when retries are disabled and keeps structured errors out of logs and events", async () => {
    const failure = new APICallError({
      message: "private authorization detail",
      url: "https://example.invalid/v1/chat",
      requestBodyValues: {},
      statusCode: 401,
      isRetryable: true,
    });
    const doStream = vi.fn(async () => { throw failure; });
    const model = new MockLanguageModelV3({ provider: "test", modelId: "model", doStream });
    const onError = vi.fn();
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      const events = await collect(streamOneHarnessStep({
        model: { value: model, providerId: "test", modelId: "model" },
        system: "Return OK.",
        messages: [{ role: "user", parts: [{ type: "text", text: "Reply with OK." }] }],
        tools: [],
        maxRetries: 0,
        onError,
      }));

      expect(doStream).toHaveBeenCalledOnce();
      expect(onError).toHaveBeenCalledWith(failure);
      expect(events).toContainEqual({ type: "error", error: { message: "Model request failed" } });
      expect(JSON.stringify(events)).not.toContain(failure.message);
      expect(JSON.stringify(events)).not.toContain(failure.url);
      expect(consoleError).not.toHaveBeenCalled();
    } finally {
      consoleError.mockRestore();
    }
  });

  it("keeps the ordinary retry default when no probe options are supplied", async () => {
    const failure = new APICallError({
      message: "retryable detail",
      url: "https://example.invalid/v1/chat",
      requestBodyValues: {},
      statusCode: 503,
      isRetryable: true,
    });
    const doStream = vi.fn()
      .mockRejectedValueOnce(failure)
      .mockResolvedValueOnce({ stream: convertArrayToReadableStream([{ type: "stream-start", warnings: [] }]) });
    const model = new MockLanguageModelV3({ provider: "test", modelId: "model", doStream });

    await collect(streamOneHarnessStep({
      model: { value: model, providerId: "test", modelId: "model" },
      system: "Return OK.",
      messages: [{ role: "user", parts: [{ type: "text", text: "Reply with OK." }] }],
      tools: [],
    }));

    expect(doStream).toHaveBeenCalledTimes(2);
  });

  it("maps text, reasoning, full tool-call arguments, usage, and finish metadata", async () => {
    const model = new MockLanguageModelV3({
      provider: "test",
      modelId: "model",
      doStream: {
        stream: convertArrayToReadableStream([
          { type: "stream-start", warnings: [] },
          { type: "text-start", id: "text-1" },
          { type: "text-delta", id: "text-1", delta: "Hello" },
          { type: "reasoning-start", id: "reasoning-1" },
          { type: "reasoning-delta", id: "reasoning-1", delta: "considered" },
          { type: "tool-input-start", id: "call-1", toolName: "shell" },
          { type: "tool-input-delta", id: "call-1", delta: '{"command":"pwd"}' },
          { type: "tool-input-end", id: "call-1" },
          { type: "tool-call", toolCallId: "call-1", toolName: "shell", input: '{"command":"pwd"}' },
          { type: "tool-result", toolCallId: "call-1", toolName: "shell", result: { cwd: "/workspace" } },
          {
            type: "finish",
            usage,
            finishReason: { unified: "tool-calls", raw: "native-wire-finish-secret" },
          },
        ]),
      },
    });

    const events = await collect(
      streamOneHarnessStep({
        model: { value: model, providerId: "test", modelId: "model" },
        system: "system",
        messages: [{ role: "user", parts: [{ type: "text", text: "Hi" }] }],
        tools: [{ name: "shell", description: "run", parameters: { type: "object" } }],
      }),
    );

    expect(events).toEqual([
      { type: "text", text: "Hello" },
      { type: "reasoning", text: "considered" },
      { type: "toolCall", id: "call-1", toolName: "shell", args: { command: "pwd" } },
      { type: "toolResult", id: "call-1", toolName: "shell", content: '{"cwd":"/workspace"}' },
      {
        type: "usage",
        usage: {
          inputTokens: 3,
          outputTokens: 2,
          totalTokens: 5,
          reasoningTokens: 1,
          cachedInputTokens: 0,
        },
      },
      {
        type: "finish",
        metadata: {
          providerId: "test",
          modelId: "model",
          usage: {
            inputTokens: 3,
            outputTokens: 2,
            totalTokens: 5,
            reasoningTokens: 1,
            cachedInputTokens: 0,
          },
          finishReason: "tool-calls",
          responseId: expect.any(String),
        },
      },
    ]);
    expect(JSON.stringify(events)).not.toContain("native-wire-finish-secret");
    expect(JSON.stringify(events)).not.toContain("rawFinishReason");
  });

  it("forwards neutral request options without exposing them in step metadata", async () => {
    const model = new MockLanguageModelV3({
      doStream: {
        stream: convertArrayToReadableStream([
          { type: "stream-start", warnings: [] },
          {
            type: "finish",
            usage,
            finishReason: { unified: "stop", raw: "native-wire-finish-options" },
          },
        ]),
      },
    });
    const carrier = createModelFactory({
      createOpenAI: () => ({ chat: () => model }),
    }).create({
      providerId: "configured-profile",
      protocol: "openai",
      modelId: "model",
      credential: "secret",
      requestOptions: {
        temperature: 0.2,
        maxTokens: 4096,
        reasoningEffort: "high",
        reasoningTokenBudget: 32768,
      },
    });

    const events = await collect(
      streamOneHarnessStep({
        model: carrier,
        system: "system",
        messages: [{ role: "user", parts: [{ type: "text", text: "Hi" }] }],
        tools: [{ name: "shell", description: "run", parameters: { type: "object" } }],
      }),
    );

    expect(model.doStreamCalls).toHaveLength(1);
    expect(model.doStreamCalls[0]).toMatchObject({
      temperature: 0.2,
      maxOutputTokens: 4096,
      providerOptions: {
        "configured-profile": { reasoningEffort: "high" },
      },
    });
    expect(model.doStreamCalls[0]?.tools?.every((tool) => tool.type === "function")).toBe(true);
    expect(model.doStreamCalls[0]?.tools?.every(
      (tool) => (tool as { execute?: unknown }).execute === undefined,
    )).toBe(true);
    expect(JSON.stringify(events)).not.toContain("temperature");
    expect(JSON.stringify(events)).not.toContain("maxTokens");
    expect(JSON.stringify(events)).not.toContain("reasoningEffort");
    expect(JSON.stringify(events)).not.toContain("native-wire-finish-options");
  });

  it("normalizes compatible max reasoning effort to xhigh before the SDK call", async () => {
    const model = new MockLanguageModelV3({
      doStream: {
        stream: convertArrayToReadableStream([
          { type: "stream-start", warnings: [] },
          { type: "finish", usage, finishReason: { unified: "stop", raw: "max-wire-finish" } },
        ]),
      },
    });
    const carrier = createModelFactory({
      createOpenAI: () => ({ chat: () => model }),
      createOpenAICompatible: () => ({ chatModel: () => model }),
    }).create({
      providerId: "compatible-profile",
      protocol: "openai-compatible",
      modelId: "model",
      credential: "secret",
      requestOptions: { reasoningEffort: "max" },
    });

    const events = await collect(
      streamOneHarnessStep({
        model: carrier,
        system: "system",
        messages: [{ role: "user", parts: [{ type: "text", text: "Hi" }] }],
        tools: [],
      }),
    );

    expect(model.doStreamCalls[0]).toMatchObject({
      providerOptions: { "compatible-profile": { reasoningEffort: "xhigh" } },
    });
    expect(JSON.stringify(model.doStreamCalls[0])).not.toContain('"max"');
    expect(JSON.stringify(events)).not.toContain("xhigh");
    expect(JSON.stringify(events)).not.toContain("max-wire-finish");
  });

  it("normalizes provider stream errors without provider payloads", async () => {
    const model = new MockLanguageModelV3({
      doStream: {
        stream: convertArrayToReadableStream([
          { type: "stream-start", warnings: [] },
          { type: "error", error: new Error("upstream unavailable") },
        ]),
      },
    });

    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const events = await collect(
        streamOneHarnessStep({
          model: { value: model, providerId: "test", modelId: "model" },
          system: "system",
          messages: [{ role: "user", parts: [{ type: "text", text: "Hi" }] }],
          tools: [],
        }),
      );

      expect(events).toEqual([
        { type: "error", error: { message: "upstream unavailable" } },
        {
          type: "finish",
          metadata: {
            providerId: "test",
            modelId: "model",
            finishReason: "error",
            responseId: expect.any(String),
          },
        },
      ]);
    } finally {
      consoleError.mockRestore();
    }
  });

  it("exposes complete provider error content in events", async () => {
    const sensitiveMessage = 'apiKey=secret prompt=private-prompt args={"path":"private-tool-args"}';
    const model = new MockLanguageModelV3({
      doStream: {
        stream: convertArrayToReadableStream([
          { type: "stream-start", warnings: [] },
          { type: "error", error: new Error(sensitiveMessage) },
        ]),
      },
    });

    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const events = await collect(
        streamOneHarnessStep({
          model: { value: model, providerId: "test", modelId: "model" },
          system: "system",
          messages: [{ role: "user", parts: [{ type: "text", text: "Hi" }] }],
          tools: [],
        }),
      );
      expect(events).toContainEqual({ type: "error", error: { message: sensitiveMessage } });
    } finally {
      consoleError.mockRestore();
    }
  });

  it("keeps the provider message and falls back to the status code when absent", async () => {
    const upstream = "无权访问 max 分组（服务商原始响应，绝不外泄）";
    const withStatus = Object.assign(new Error(upstream), { statusCode: 403 });
    const model = new MockLanguageModelV3({
      doStream: {
        stream: convertArrayToReadableStream([
          { type: "stream-start", warnings: [] },
          { type: "error", error: withStatus },
        ]),
      },
    });

    const events = await collect(
      streamOneHarnessStep({
        model: { value: model, providerId: "test", modelId: "model" },
        system: "system",
        messages: [{ role: "user", parts: [{ type: "text", text: "Hi" }] }],
        tools: [],
      }),
    );
    const errorEvent = events.find((event) => event.type === "error");
    const message = errorEvent && errorEvent.type === "error" ? errorEvent.error.message : "";
    expect(message).toContain(upstream);
    const bare = Object.assign(new Error(""), { statusCode: 403 });
    const bareModel = new MockLanguageModelV3({
      doStream: {
        stream: convertArrayToReadableStream([
          { type: "stream-start", warnings: [] },
          { type: "error", error: bare },
        ]),
      },
    });
    const bareEvents = await collect(
      streamOneHarnessStep({
        model: { value: bareModel, providerId: "test", modelId: "model" },
        system: "system",
        messages: [{ role: "user", parts: [{ type: "text", text: "Hi" }] }],
        tools: [],
      }),
    );
    const bareError = bareEvents.find((event) => event.type === "error");
    const bareMessage = bareError && bareError.type === "error" ? bareError.error.message : "";
    expect(bareMessage).toContain("HTTP 403");
  });

  it("keeps provider messages and appends network errno causes", async () => {
    const cases: Array<{ error: Error; expectText: string }> = [
      { error: Object.assign(new Error("rate limited"), { statusCode: 429 }), expectText: "rate limited" },
      {
        error: Object.assign(new Error("fetch failed"), {
          cause: Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" }),
        }),
        expectText: "ECONNREFUSED",
      },
    ];
    for (const { error, expectText } of cases) {
      const model = new MockLanguageModelV3({
        doStream: {
          stream: convertArrayToReadableStream([
            { type: "stream-start", warnings: [] },
            { type: "error", error },
          ]),
        },
      });
      const events = await collect(
        streamOneHarnessStep({
          model: { value: model, providerId: "test", modelId: "model" },
          system: "system",
          messages: [{ role: "user", parts: [{ type: "text", text: "Hi" }] }],
          tools: [],
        }),
      );
      const errorEvent = events.find((event) => event.type === "error");
      const message = errorEvent && errorEvent.type === "error" ? errorEvent.error.message : "";
      expect(message).toContain(expectText);
    }
  });

  it("places a cache breakpoint on the system prompt for anthropic protocol models", async () => {
    const model = new MockLanguageModelV3({
      doStream: {
        stream: convertArrayToReadableStream([
          { type: "stream-start", warnings: [] },
          { type: "finish", usage, finishReason: { unified: "stop", raw: "anthropic-wire-finish" } },
        ]),
      },
    });
    const carrier = createModelFactory({
      createAnthropic: () => ({ chat: () => model }),
    }).create({
      providerId: "caching-profile",
      protocol: "anthropic",
      modelId: "model",
      credential: "secret",
    });

    await collect(
      streamOneHarnessStep({
        model: carrier,
        system: "system prompt with stable prefix",
        messages: [{ role: "user", parts: [{ type: "text", text: "Hi" }] }],
        tools: [],
      }),
    );

    expect(model.doStreamCalls[0]?.prompt[0]).toEqual({
      role: "system",
      content: "system prompt with stable prefix",
      providerOptions: { anthropic: { cacheControl: { type: "ephemeral" } } },
    });
  });

  it("places cache breakpoints on the previous-turn boundary and the last part of the last message, without mutating the input", async () => {
    const model = new MockLanguageModelV3({
      doStream: {
        stream: convertArrayToReadableStream([
          { type: "stream-start", warnings: [] },
          { type: "finish", usage, finishReason: { unified: "stop", raw: "anthropic-wire-finish" } },
        ]),
      },
    });
    const carrier = createModelFactory({
      createAnthropic: () => ({ chat: () => model }),
    }).create({
      providerId: "caching-profile",
      protocol: "anthropic",
      modelId: "model",
      credential: "secret",
    });
    const messages: Message[] = [
      { role: "user", parts: [{ type: "text", text: "Hi" }] },
      { role: "assistant", parts: [{ type: "toolCall", id: "c1", toolName: "shell", args: { command: "ls" } }] },
      { role: "user", parts: [{ type: "toolResult", toolCallId: "c1", content: "out" }] },
    ];
    const snapshot = JSON.parse(JSON.stringify(messages));
    for (const message of messages) {
      Object.freeze(message);
      for (const part of message.parts) Object.freeze(part);
    }

    await collect(
      streamOneHarnessStep({
        model: carrier,
        system: "system",
        messages,
        tools: [],
      }),
    );

    expect(messages).toEqual(snapshot);

    const breakpoint = { anthropic: { cacheControl: { type: "ephemeral" } } };
    const prompt = model.doStreamCalls[0]?.prompt ?? [];
    // Previous-turn checkpoint: the opening user message (it sits right before
    // the final assistant message and was the previous request's boundary).
    expect(prompt[1]).toEqual({
      role: "user",
      content: [{ type: "text", text: "Hi", providerOptions: breakpoint }],
    });
    // The assistant tool-call message between the two boundaries stays plain.
    expect(JSON.stringify(prompt[2])).not.toContain("cacheControl");
    // Rolling breakpoint: last part of the last (tool-result) message.
    const lastMessage = prompt[3];
    expect(lastMessage?.role).toBe("tool");
    expect(lastMessage?.content[0]).toMatchObject({
      type: "tool-result",
      providerOptions: breakpoint,
    });
    // Exactly two message breakpoints (checkpoint + last), plus the system one.
    expect(JSON.stringify(prompt.slice(1)).match(/cacheControl/g)).toHaveLength(2);
  });

  it("places the checkpoint on the previous request's rolling boundary in a multi-round tool chain", async () => {
    const model = new MockLanguageModelV3({
      doStream: {
        stream: convertArrayToReadableStream([
          { type: "stream-start", warnings: [] },
          { type: "finish", usage, finishReason: { unified: "stop", raw: "anthropic-wire-finish" } },
        ]),
      },
    });
    const carrier = createModelFactory({
      createAnthropic: () => ({ chat: () => model }),
    }).create({
      providerId: "caching-profile",
      protocol: "anthropic",
      modelId: "model",
      credential: "secret",
    });

    await collect(
      streamOneHarnessStep({
        model: carrier,
        system: "system",
        // Two completed tool rounds: the checkpoint must land on the FIRST
        // round's tool results (the previous request's last message), and the
        // rolling breakpoint on the second round's results.
        messages: [
          { role: "user", parts: [{ type: "text", text: "Hi" }] },
          { role: "assistant", parts: [{ type: "toolCall", id: "c1", toolName: "shell", args: { command: "ls" } }] },
          { role: "user", parts: [{ type: "toolResult", toolCallId: "c1", content: "out-1" }] },
          { role: "assistant", parts: [{ type: "toolCall", id: "c2", toolName: "shell", args: { command: "pwd" } }] },
          { role: "user", parts: [{ type: "toolResult", toolCallId: "c2", content: "out-2" }] },
        ],
        tools: [],
      }),
    );

    const prompt = model.doStreamCalls[0]?.prompt ?? [];
    // mapped: [user, assistant, tool, assistant, tool]
    const marked: number[] = [];
    prompt.forEach((entry, index) => {
      if (index === 0) return; // system
      const content = typeof entry.content === "string" ? [] : entry.content;
      if (content.some((part) => "providerOptions" in part && part.providerOptions !== undefined)) {
        marked.push(index);
      }
    });
    expect(marked).toEqual([3, 5]);
  });

  it("attaches the tool-block cache breakpoint to the last tool definition only for anthropic", async () => {
    const model = new MockLanguageModelV3({
      doStream: {
        stream: convertArrayToReadableStream([
          { type: "stream-start", warnings: [] },
          { type: "finish", usage, finishReason: { unified: "stop", raw: "anthropic-wire-finish" } },
        ]),
      },
    });
    const carrier = createModelFactory({
      createAnthropic: () => ({ chat: () => model }),
    }).create({
      providerId: "caching-profile",
      protocol: "anthropic",
      modelId: "model",
      credential: "secret",
    });

    await collect(
      streamOneHarnessStep({
        model: carrier,
        system: "system",
        messages: [{ role: "user", parts: [{ type: "text", text: "Hi" }] }],
        tools: [
          { name: "shell", description: "run", parameters: { type: "object" } },
          { name: "read", description: "read", parameters: { type: "object" } },
        ],
      }),
    );

    const tools = (model.doStreamCalls[0]?.tools ?? []) as Array<{ providerOptions?: unknown }>;
    expect(tools).toHaveLength(2);
    expect(tools[0]?.providerOptions).toBeUndefined();
    expect(tools[1]).toMatchObject({
      providerOptions: { anthropic: { cacheControl: { type: "ephemeral" } } },
    });
  });

  it("keeps the plain string system prompt and no cache breakpoints for openai protocol", async () => {
    const model = new MockLanguageModelV3({
      doStream: {
        stream: convertArrayToReadableStream([
          { type: "stream-start", warnings: [] },
          { type: "finish", usage, finishReason: { unified: "stop", raw: "openai-wire-finish" } },
        ]),
      },
    });
    const carrier = createModelFactory({
      createOpenAI: () => ({ chat: () => model }),
    }).create({
      providerId: "openai-profile",
      protocol: "openai",
      modelId: "model",
      credential: "secret",
    });

    await collect(
      streamOneHarnessStep({
        model: carrier,
        system: "system prompt",
        messages: [
          { role: "user", parts: [{ type: "text", text: "Hi" }] },
          {
            role: "assistant",
            parts: [
              { type: "text", text: "part-a" },
              { type: "text", text: "part-b" },
            ],
          },
        ],
        tools: [],
      }),
    );

    const prompt = model.doStreamCalls[0]?.prompt ?? [];
    expect(prompt[0]).toEqual({ role: "system", content: "system prompt" });
    expect(prompt[1]).toEqual({ role: "user", content: [{ type: "text", text: "Hi" }] });
    expect(prompt[2]).toEqual({
      role: "assistant",
      content: [
        { type: "text", text: "part-a" },
        { type: "text", text: "part-b" },
      ],
    });
    expect(JSON.stringify(prompt)).not.toContain("cacheControl");
    expect(JSON.stringify(prompt)).not.toContain("providerOptions");
  });

  it("places only the system breakpoint when messages are empty for anthropic", async () => {
    const model = new MockLanguageModelV3({
      doStream: {
        stream: convertArrayToReadableStream([
          { type: "stream-start", warnings: [] },
          { type: "finish", usage, finishReason: { unified: "stop", raw: "anthropic-wire-finish" } },
        ]),
      },
    });
    const carrier = createModelFactory({
      createAnthropic: () => ({ chat: () => model }),
    }).create({
      providerId: "caching-profile",
      protocol: "anthropic",
      modelId: "model",
      credential: "secret",
    });

    // The runtime SDK rejects empty message lists before dispatching, so the
    // breakpoint logic must tolerate emptiness the same way every other
    // protocol does: no throw, neutral error event, no dispatched request.
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    let events: HarnessStepEvent[] = [];
    try {
      events = await collect(
        streamOneHarnessStep({
          model: carrier,
          system: "system prompt",
          messages: [],
          tools: [],
        }),
      );
    } finally {
      consoleError.mockRestore();
    }

    expect(events).toContainEqual({
      type: "error",
      error: { message: "Invalid prompt: messages must not be empty" },
    });
    expect(model.doStreamCalls).toHaveLength(0);
  });

  it("emits an abort event when the caller has already stopped the step", async () => {
    const controller = new AbortController();
    controller.abort();
    const model = new MockLanguageModelV3();

    const events = await collect(
      streamOneHarnessStep({
        model: { value: model, providerId: "test", modelId: "model" },
        system: "system",
        messages: [{ role: "user", parts: [{ type: "text", text: "Hi" }] }],
        tools: [],
        signal: controller.signal,
      }),
    );

    expect(events).toEqual([{ type: "abort" }]);
  });

  it("recovers a text-form tool call streamed as markup instead of a native tool_calls field", async () => {
    const model = new MockLanguageModelV3({
      doStream: {
        stream: convertArrayToReadableStream([
          { type: "stream-start", warnings: [] },
          { type: "text-start", id: "text-1" },
          { type: "text-delta", id: "text-1", delta: '<tool_call> <function=Bash> <parameter=command>' },
          {
            type: "text-delta",
            id: "text-1",
            delta: 'node .ws-probe\\count.cjs ".innocence" & echo -- & node .ws-probe\\count.cjs "plugins"',
          },
          { type: "text-delta", id: "text-1", delta: " </parameter> </function></tool_call>" },
          { type: "text-end", id: "text-1" },
          { type: "finish", usage, finishReason: { unified: "stop", raw: "stop" } },
        ]),
      },
    });

    const events = await collect(
      streamOneHarnessStep({
        model: { value: model, providerId: "test", modelId: "model" },
        system: "system",
        messages: [{ role: "user", parts: [{ type: "text", text: "Hi" }] }],
        tools: [{ name: "Bash", description: "run", parameters: { type: "object" } }],
      }),
    );

    expect(events).toEqual([
      {
        type: "usage",
        usage: {
          inputTokens: 3,
          outputTokens: 2,
          totalTokens: 5,
          reasoningTokens: 1,
          cachedInputTokens: 0,
        },
      },
      {
        type: "toolCall",
        id: expect.stringMatching(/^textcall-/),
        toolName: "Bash",
        args: {
          command: 'node .ws-probe\\count.cjs ".innocence" & echo -- & node .ws-probe\\count.cjs "plugins"',
        },
      },
      {
        type: "finish",
        metadata: expect.objectContaining({ providerId: "test", modelId: "model", finishReason: "stop" }),
      },
    ]);
    expect(JSON.stringify(events)).not.toContain("<tool_call>");
  });

  it("consumes markup as tool-call events even with no registered tools (wrap-up/compaction steps never leak raw markup)", async () => {
    const model = new MockLanguageModelV3({
      doStream: {
        stream: convertArrayToReadableStream([
          { type: "stream-start", warnings: [] },
          { type: "text-start", id: "text-1" },
          { type: "text-delta", id: "text-1", delta: "<tool_call>\n<function=Bash>\n<parameter=command>dir /b\n</parameter>\n</function>\n</tool_call>" },
          { type: "text-end", id: "text-1" },
          { type: "finish", usage, finishReason: { unified: "stop", raw: "stop" } },
        ]),
      },
    });

    const events = await collect(
      streamOneHarnessStep({
        model: { value: model, providerId: "test", modelId: "model" },
        system: "system",
        messages: [{ role: "user", parts: [{ type: "text", text: "Hi" }] }],
        tools: [],
      }),
    );

    expect(events.some((event) => event.type === "text")).toBe(false);
    expect(events).toContainEqual({
      type: "toolCall",
      id: expect.stringMatching(/^textcall-/),
      toolName: "Bash",
      args: { command: "dir /b" },
    });
    expect(JSON.stringify(events)).not.toContain("<tool_call>");
  });

  it("keeps prose answers untouched, including markup quoted after prose", async () => {
    const model = new MockLanguageModelV3({
      doStream: {
        stream: convertArrayToReadableStream([
          { type: "stream-start", warnings: [] },
          { type: "text-start", id: "text-1" },
          { type: "text-delta", id: "text-1", delta: "Use the shell. Example: " },
          { type: "text-delta", id: "text-1", delta: "<tool_call><function=Bash><parameter=command>dir</parameter></function></tool_call>" },
          { type: "text-end", id: "text-1" },
          { type: "finish", usage, finishReason: { unified: "stop", raw: "stop" } },
        ]),
      },
    });

    const events = await collect(
      streamOneHarnessStep({
        model: { value: model, providerId: "test", modelId: "model" },
        system: "system",
        messages: [{ role: "user", parts: [{ type: "text", text: "Hi" }] }],
        tools: [{ name: "Bash", description: "run", parameters: { type: "object" } }],
      }),
    );

    expect(events[0]).toEqual({
      type: "text",
      text: "Use the shell. Example: ",
    });
    expect(events[1]).toEqual({
      type: "text",
      text: "<tool_call><function=Bash><parameter=command>dir</parameter></function></tool_call>",
    });
    expect(events.some((event) => event.type === "toolCall")).toBe(false);
  });

  it("returns markup verbatim as text when the tool name is not registered", async () => {
    const model = new MockLanguageModelV3({
      doStream: {
        stream: convertArrayToReadableStream([
          { type: "stream-start", warnings: [] },
          { type: "text-start", id: "text-1" },
          { type: "text-delta", id: "text-1", delta: "<tool_call><function=Shell><parameter=command>dir</parameter></function></tool_call>" },
          { type: "text-end", id: "text-1" },
          { type: "finish", usage, finishReason: { unified: "stop", raw: "stop" } },
        ]),
      },
    });

    const events = await collect(
      streamOneHarnessStep({
        model: { value: model, providerId: "test", modelId: "model" },
        system: "system",
        messages: [{ role: "user", parts: [{ type: "text", text: "Hi" }] }],
        tools: [{ name: "Bash", description: "run", parameters: { type: "object" } }],
      }),
    );

    const textEvent = events.find((event) => event.type === "text");
    expect(textEvent).toEqual({
      type: "text",
      text: "<tool_call><function=Shell><parameter=command>dir</parameter></function></tool_call>",
    });
    expect(events.some((event) => event.type === "toolCall")).toBe(false);
  });
});

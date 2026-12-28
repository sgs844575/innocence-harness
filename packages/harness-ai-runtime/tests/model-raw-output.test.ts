import { describe, expect, it } from "vitest";
import { z } from "zod";
import compatible from "@innocenceharness/provider-openai";
import { createStructuredOutputPort, streamOneHarnessStep, type HarnessStepEvent } from "../src/index";

const audio = { id: "media", data: "QUJD", transcript: "reply", expires_at: 4100000000 };
const file = { type: "image_generation_call", id: "media", result: "QUJD" };
const text = '{"result":"OK"}';
const base = { model: "sample", id: "id", created: 1 };
const event = (data: unknown) => "data: " + JSON.stringify(data) + "\n\n";

function audioResponse(streaming: boolean, mixed: boolean) {
  const body = { audio, ...(mixed && { content: text }) };
  if (!streaming) return Response.json({
    ...base, choices: [{ index: 0, message: { role: "assistant", ...body }, finish_reason: "stop" }],
  });
  return new Response(event({ ...base, choices: [{ index: 0, delta: body, finish_reason: null }] }) +
    event({ ...base, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }) + "data: [DONE]\n\n",
    { headers: { "content-type": "text/event-stream" } });
}

function request(streaming: boolean, reply: () => Response, apiFormat: "responses" | "chat-completions" = "chat-completions") {
  return {
    system: "Reply with the result.", tools: [], messages: [{ role: "user" as const, parts: [{ type: "text" as const, text: "Result?" }] }],
    model: compatible({
      apiFormat, apiKey: "fake", model: "sample", id: "test", baseURL: "https://fixture.invalid/v1",
      capabilities: { streaming, tools: true, structuredOutput: true }, fetchImpl: async () => reply(),
    }),
  };
}

async function collect(args: ReturnType<typeof request>) {
  const events: HarnessStepEvent[] = [];
  for await (const part of streamOneHarnessStep(args)) events.push(part);
  return events;
}

function expectRejected(events: HarnessStepEvent[]) {
  expect(events).toContainEqual({ type: "error", error: { message: "This request cannot return non-text output" } });
  expect(events.some((part) => part.type === "toolCall" || part.type === "toolResult" ||
    (part.type === "finish" && part.metadata.finishReason === "stop"))).toBe(false);
  expect(JSON.stringify(events)).not.toContain("QUJD");
}

describe("真实接口的非文本回复", () => {
  it.each([true, false])("不静默丢弃纯音频或混合输出，流式 %s", async (streaming) => {
    for (const mixed of [true, false]) {
      expectRejected(await collect(request(streaming, () => audioResponse(streaming, mixed))));
    }
  });

  it("服务端产图结果不能作为本地工具请求", async () => {
    const message = { type: "message", role: "assistant", id: "m", status: "completed",
      content: [{ type: "output_text", text, annotations: [] }] };
    for (const output of [[file], [message, file]]) {
      expectRejected(await collect(request(false, () => Response.json({
        ...base, object: "response", created_at: 1, status: "completed", output,
      }), "responses")));
    }
  });

  it("结构化提取之前检查音频，即使文本本身合法", async () => {
    const args = request(false, () => audioResponse(false, true));
    const port = createStructuredOutputPort();
    await expect(port.generate({ ...args, schema: z.object({ result: z.string() }) })).rejects.toThrow();
  });
});

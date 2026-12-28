import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { Message } from "@innocenceharness/harness-session";
import { createTurnWrites } from "../src/runtime-turn-writes";
import { DEFAULT_ROUTE_ID, type RuntimeOptions } from "../src/runtime-types";
import { decodeTranscript } from "../src/transcript";

function message(role: Message["role"], text: string): Message {
  return { role, parts: [{ type: "text", text }] };
}

describe("回合写入与上下文压缩", () => {
  it.each(["before", "pending", "committed"])("压缩后仅写本轮新增内容和计量，写入进度 %s", async (state) => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "turn-usage-"));
    try {
      const file = path.join(root, "test.jsonl");
      const options = { transcriptFileFor: () => file, hooks: { log: vi.fn() } } as unknown as RuntimeOptions;
      const history = Array.from({ length: 12 }, (_, i) => message(i % 2 ? "assistant" : "user", "old"));
      const request = { sessionId: "test", taskId: "", routeId: DEFAULT_ROUTE_ID, messageId: "m", text: "prompt" };
      const writes = createTurnWrites(options, request, DEFAULT_ROUTE_ID, history);
      await writes.prompt();
      const expected = [message("user", "prompt")];
      history.push(...expected);
      writes.capture();
      if (state !== "before") {
        const step: Message[] = [
          { role: "assistant", parts: [{ type: "toolCall", toolName: "Read", id: "x", args: {} }] },
          { role: "user", parts: [{ type: "toolResult", toolCallId: "x", content: "ok" }] },
        ];
        history.push(...step);
        expected.push(...step);
        const pending = writes.enqueue();
        if (state === "committed") await pending;
        else await Promise.resolve();
        writes.capture();
      }
      // 压缩只改变模型上下文。即使先前步骤已经退出窗口，桌面记录仍应保留。
      const removed = state === "before" ? 8 : history.length;
      history.splice(0, removed, message("user", "summary"));
      writes.compacted(removed);
      const reply = message("assistant", "reply");
      history.push(reply);
      expected.push(reply);
      const completion = {
        providerId: "p", modelId: "m", finishReason: "stop" as const, aborted: false,
        usage: { inputTokens: 500, outputTokens: 100 }, usageIncomplete: true,
      };
      await writes.enqueue(completion);
      await writes.finish();
      const decoded = decodeTranscript(await fs.readFile(file, "utf8"));
      expect(decoded.history.map(({ role, parts }) => ({ role, parts }))).toEqual(expected);
      expect(decoded.history.at(-1)?.completion).toEqual(completion);
      expect(options.hooks.log).not.toHaveBeenCalled();
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });
});

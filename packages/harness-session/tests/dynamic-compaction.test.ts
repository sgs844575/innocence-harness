import { describe, expect, it } from "vitest";
import { estimateTokens as countTokens } from "@innocenceharness/harness-context-meter";
import { ContextManager, estimateTokens, textMessage, type Provider } from "../src";

const provider: Provider = {
  id: "summary",
  async *chat() { yield { type: "text", text: "Completed investigation; implementation remains." }; },
};
const history = () => Array.from({ length: 60 }, (_, i) =>
  textMessage(i % 2 ? "assistant" : "user", "x".repeat(1000)));

describe("window-aware compaction", () => {
  it("输入上限单独生效，输出预留不超过指定的最大输出", () => {
    const messages = [textMessage("user", "x".repeat(4_000))];
    expect(new ContextManager({ maxInput: 1_100, contextWindow: 32_000 }).needsCompaction(messages)).toBe(true);
    expect(new ContextManager({ maxInput: 1_400 }).needsCompaction(messages, 200)).toBe(true);
    expect(new ContextManager({ contextWindow: 1_400, maxOutput: 32 }).needsCompaction(messages)).toBe(false);
  });

  it("硬上限下整条保留带附件的提问，但不从工具结果处切分", async () => {
    const first = [textMessage("user", "x".repeat(6300)), textMessage("assistant", "old")];
    const tail = textMessage("user", "now");
    const ref = { key: "sample", mediaType: "text/plain", byteLength: 4 };
    tail.parts.push({ type: "attachment", name: "note", source: ref, representations: [{ kind: "text", content: ref }] });
    const manager = new ContextManager({ contextWindow: 1024, maxInput: 512 });
    const withFile = [...first, tail];
    expect(await manager.maybeCompact(withFile, provider)).toBe(true);
    expect(withFile.at(-1)).toBe(tail);
    const mixed = structuredClone(tail);
    mixed.parts.push({ type: "toolResult", toolCallId: "call", content: "ok" });
    const withTool = [...first, mixed];
    expect(await manager.maybeCompact(withTool, provider)).toBe(false);
    expect(withTool).toEqual([...first, mixed]);
  });

  it("旧历史超过单次输入时分段摘要，所有请求遵守同一上限并保留末尾消息", async () => {
    const messages = Array.from({ length: 16 }, (_, index) =>
      textMessage(index % 2 ? "assistant" : "user", "文".repeat(130) + index));
    const amounts: number[] = [];
    const last = messages.at(-1);
    const manager = new ContextManager({ maxInput: 600, contextWindow: 4000, keepRecent: 2 });
    const compacted = await manager.maybeCompact(messages, {
      id: "summary",
      async *chat(req) {
        const part = req.messages[0]!.parts[0]!;
        if (part.type !== "text") throw new Error("unexpected input");
        amounts.push(countTokens(req.system) + countTokens(part.text));
        yield { type: "text", text: "摘要" };
      },
    });
    expect(compacted).toBe(true);
    expect(amounts.length).toBeGreaterThan(1);
    expect(Math.max(...amounts)).toBeLessThanOrEqual(600);
    expect(messages.at(-1)).toBe(last);
  });

  it("分段摘要失败或超出预算时，历史一字不丢", async () => {
    const messages = history();
    const before = structuredClone(messages);
    const manager = new ContextManager({ maxInput: 800, keepRecent: 2 });
    let calls = 0;
    expect(await manager.maybeCompact(messages, {
      id: "summary",
      async *chat() {
        if (++calls === 1) yield { type: "text", text: "summary" };
      },
    })).toBe(false);
    expect(calls).toBe(2);
    expect(messages).toEqual(before);
  });

  it("硬上限迫使缩短最近消息时仍尽可能保留完整对话", async () => {
    const tail = [textMessage("user", "Keep"), textMessage("assistant", "OK"), textMessage("user", "Continue")];
    const messages = [textMessage("user", "x".repeat(1_600)), textMessage("assistant", "Old"), ...tail];
    const manager = new ContextManager({ maxInput: 300, contextWindow: 2_000 });
    expect(await manager.maybeCompact(messages, provider)).toBe(true);
    expect(messages.slice(1)).toEqual(tail);
  });

  it("分段摘要中止后不提交部分结果", async () => {
    const messages = history();
    const before = [...messages];
    const controller = new AbortController();
    const manager = new ContextManager({ maxInput: 800 });
    expect(await manager.maybeCompact(messages, {
      id: "summary",
      async *chat() {
        yield { type: "text", text: "Incomplete" };
        controller.abort();
      },
    }, controller.signal)).toBe(false);
    expect(messages).toEqual(before);
  });

  it("旧式提供方在摘要中附带工具调用时不替换历史", async () => {
    const messages = history();
    const before = [...messages];
    const manager = new ContextManager({ maxContextTokens: 1 });
    expect(await manager.maybeCompact(messages, {
      id: "summary",
      async *chat() {
        yield { type: "text", text: "Partial summary" };
        yield { type: "toolCall", id: "a", toolName: "Read", args: {} };
      },
    })).toBe(false);
    expect(messages).toEqual(before);
  });

  it("uses the configured window and accounts for request overhead", () => {
    const messages = history();
    expect(new ContextManager({ contextWindow: 100_000 }).needsCompaction(messages)).toBe(false);
    expect(new ContextManager({ contextWindow: 20_000 }).needsCompaction(messages)).toBe(true);
    const manager = new ContextManager({ contextWindow: 30_000 });
    expect(manager.needsCompaction(messages)).toBe(false);
    expect(manager.needsCompaction(messages, 10_000)).toBe(true);
  });

  it("keeps a token-budgeted suffix and leaves room for cached append-only steps", async () => {
    const messages = history();
    const original = [...messages];
    const manager = new ContextManager({ contextWindow: 20_000 });
    expect(await manager.maybeCompact(messages, provider)).toBe(true);
    expect(messages.length).toBeGreaterThan(7);
    expect(estimateTokens(messages)).toBeLessThan(8500);
    expect(messages.slice(1)).toEqual(original.slice(-(messages.length - 1)));
    expect(messages.at(-1)).toBe(original.at(-1));
    const prefix = JSON.stringify(messages);
    expect(await manager.maybeCompact(messages, provider)).toBe(false);
    expect(JSON.stringify(messages)).toBe(prefix);
    messages.push(textMessage("user", "Continue."));
    expect(await manager.maybeCompact(messages, provider)).toBe(false);
  });

  it("falls back for invalid windows and keeps oversized recent messages intact", async () => {
    expect(new ContextManager({ contextWindow: NaN }).needsCompaction(history())).toBe(false);
    const messages = [textMessage("user", "x".repeat(100_000))];
    const before = JSON.stringify(messages);
    expect(await new ContextManager({ contextWindow: 1000 }).maybeCompact(messages, provider)).toBe(false);
    expect(JSON.stringify(messages)).toBe(before);
  });
});

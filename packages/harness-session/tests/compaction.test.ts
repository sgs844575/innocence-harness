import { describe, expect, it } from "vitest";
import {
  ContextManager,
  SUMMARIZE_SYSTEM_PROMPT,
  estimateTokens,
  findSplitIndex,
  textMessage,
  toTranscript,
  type Delta,
  type Message,
  type Provider,
} from "../src";
import { estimateInputTokens } from "../src/request-budget";

function summarizingProvider(seen: string[] = []): Provider {
  return {
    id: "summarizer",
    async *chat(req): AsyncIterable<Delta> {
      seen.push(req.system);
      if (req.system !== SUMMARIZE_SYSTEM_PROMPT) {
        yield { type: "text", text: "final" };
        return;
      }
      yield { type: "text", text: "这是压缩后的摘要。" };
    },
  };
}

describe("estimateTokens / findSplitIndex", () => {
  it("grows with content", () => {
    expect(estimateTokens([textMessage("user", "hello world")])).toBeGreaterThan(0);
  });

  it("accounts for each stored tool image when deciding whether to compact", () => {
    const previewRef = { key: `sha256:${"1".repeat(64)}`, mediaType: "image/png", byteLength: 5000, estimatedTokens: 1200 };
    const result = { type: "toolResult" as const, toolCallId: "a", content: "image", previewRef };
    const manager = new ContextManager({ maxContextTokens: 2000 });
    expect(manager.needsCompaction([{ role: "user", parts: [result] }])).toBe(false);
    expect(manager.needsCompaction([{ role: "user", parts: [result, { ...result, toolCallId: "b" }] }])).toBe(true);
  });

  it("splits only on plain user text messages and keeps the recent tail", () => {
    const msgs = [
      textMessage("user", "q1"),
      textMessage("assistant", "a1"),
      textMessage("user", "q2"),
      textMessage("assistant", "a2"),
      textMessage("user", "q3"),
      textMessage("assistant", "a3"),
    ];
    // keepRecent=3 -> maxSplit=3 -> messages[3] is assistant, walk back to 2 (user q2).
    expect(findSplitIndex(msgs, 3)).toBe(2);
    // keepRecent too large -> no safe split.
    expect(findSplitIndex(msgs, 10)).toBe(0);
  });

  it("never splits on a message carrying tool results", () => {
    const msgs = [
      textMessage("user", "q1"),
      textMessage("assistant", "a1"),
      {
        role: "user" as const,
        parts: [{ type: "toolResult" as const, toolCallId: "c1", content: "r" }],
      },
      textMessage("assistant", "a2"),
      textMessage("user", "q2"),
    ];
    expect(findSplitIndex(msgs, 2)).toBe(0);
  });
});

describe("ContextManager.maybeCompact", () => {
  it("显示终态不会跨过旧压缩阈值，参数中同名字段仍计入请求", async () => {
    const result = { type: "toolResult" as const, toolCallId: "c", content: "abc" };
    const original: Message[] = [
      textMessage("user", "one"),
      { role: "assistant", parts: [{
        type: "toolCall", id: "c", toolName: "Read", args: { outcome: "keep", meta: { outcome: "visible" } },
      }] },
      { role: "user", parts: [result] },
      textMessage("user", "two"),
    ];
    const messages = original.slice();
    messages[2] = { role: "user", parts: [{ ...result, outcome: "success" }] };
    const before = JSON.stringify(messages);
    expect(Math.ceil(before.length / 4)).toBe(87);
    expect(estimateTokens(original)).toBe(82);
    expect(estimateInputTokens(messages)).toBe(estimateInputTokens(original));
    expect(toTranscript(messages)).toBe(toTranscript(original));
    expect(toTranscript(messages)).toContain('"outcome":"visible"');
    const seen: string[] = [];
    const manager = new ContextManager({ maxContextTokens: 82, keepRecent: 1 });
    expect(await manager.maybeCompact(messages, summarizingProvider(seen))).toBe(false);
    expect(seen).toEqual([]);
    expect(estimateTokens(messages)).toBe(82);
    expect(JSON.stringify(messages)).toBe(before);
  });

  it("does nothing under threshold", async () => {
    const cm = new ContextManager({ maxContextTokens: 1_000_000 });
    const messages = [textMessage("user", "hi")];
    const changed = await cm.maybeCompact(messages, summarizingProvider());
    expect(changed).toBe(false);
    expect(messages).toHaveLength(1);
  });

  it("replaces old turns with a summary message, keeps tail verbatim", async () => {
    const cm = new ContextManager({ maxContextTokens: 1, keepRecent: 2 });
    const messages = [
      textMessage("user", "第一个问题，很长很长".repeat(20)),
      textMessage("assistant", "第一个回答"),
      textMessage("user", "第二个问题"),
      textMessage("assistant", "第二个回答"),
      textMessage("user", "第三个问题"),
      textMessage("assistant", "第三个回答"),
    ];
    const seen: string[] = [];
    const changed = await cm.maybeCompact(messages, summarizingProvider(seen));
    expect(changed).toBe(true);
    expect(seen).toContain(SUMMARIZE_SYSTEM_PROMPT);
    expect(messages[0].parts[0]).toMatchObject({ type: "text" });
    expect((messages[0].parts[0] as { text: string }).text).toContain("压缩后的摘要");
    // tail preserved verbatim
    expect(messages[messages.length - 2]).toEqual(textMessage("user", "第三个问题"));
    expect(messages[messages.length - 1]).toEqual(textMessage("assistant", "第三个回答"));
  });

  it("is a no-op when no safe split exists even over threshold", async () => {
    const cm = new ContextManager({ maxContextTokens: 1, keepRecent: 2 });
    const messages = [
      textMessage("user", "x".repeat(200)),
      textMessage("assistant", "y".repeat(200)),
    ];
    const changed = await cm.maybeCompact(messages, summarizingProvider());
    expect(changed).toBe(false);
    expect(messages).toHaveLength(2);
  });
});

describe("compaction disclosure", () => {
  function longHistory() {
    return [
      textMessage("user", "第一个问题，很长很长".repeat(20)),
      textMessage("assistant", "第一个回答"),
      textMessage("user", "第二个问题"),
      textMessage("assistant", "第二个回答"),
      textMessage("user", "第三个问题"),
      textMessage("assistant", "第三个回答"),
    ];
  }

  it("appends an English completeness disclosure after the summary body", async () => {
    const cm = new ContextManager({ maxContextTokens: 1, keepRecent: 2 });
    const messages = longHistory();
    const changed = await cm.maybeCompact(messages, summarizingProvider());
    expect(changed).toBe(true);
    const text = (messages[0].parts[0] as { text: string }).text;
    expect(text.startsWith("[此前对话已压缩为摘要]\n")).toBe(true);
    expect(text).toContain("压缩后的摘要");
    // disclosure anchors: condensed/summary wording + explicit re-verify ask
    expect(text).toMatch(/condensed|summary/i);
    expect(text).toMatch(/re-?verify/i);
    // the disclosure sits after the summary body, not inside the head marker
    expect(text.indexOf("压缩后的摘要")).toBeLessThan(text.search(/re-?verify/i));
    // partial-compaction boundary: recent turns are explicitly declared intact
    expect(text).toMatch(/verbatim|boundary/i);
  });

  it("leaves messages byte-identical on every uncompressed path", async () => {
    // under threshold
    const under = new ContextManager({ maxContextTokens: 1_000_000 });
    const quiet = longHistory();
    const quietBefore = JSON.stringify(quiet);
    await expect(under.maybeCompact(quiet, summarizingProvider())).resolves.toBe(false);
    expect(JSON.stringify(quiet)).toBe(quietBefore);

    // over threshold but no safe split
    const noSplit = new ContextManager({ maxContextTokens: 1, keepRecent: 2 });
    const pair = [textMessage("user", "x".repeat(200)), textMessage("assistant", "y".repeat(200))];
    const pairBefore = JSON.stringify(pair);
    await expect(noSplit.maybeCompact(pair, summarizingProvider())).resolves.toBe(false);
    expect(JSON.stringify(pair)).toBe(pairBefore);
  });
});

import { describe, expect, it } from "vitest";
import type { Message } from "@innocenceharness/harness-session";
import {
  canonicalizeHistory,
  decodeTranscript,
  encodeContextUsage,
  encodeSessionMeta,
  encodeTurnDelta,
  encodeTurnV2,
  encodeTurnV3,
  type TurnRecordV3,
} from "../src/transcript";

const pair = (user: string, answer: string): Message[] => [
  { role: "user", parts: [{ type: "text", text: user }] },
  { role: "assistant", parts: [{ type: "text", text: answer }] },
];
const text = (m: Message) => m.parts.filter((p) => p.type === "text").map((p) => p.text).join("");

describe("session-meta self-describing header", () => {
  it("collects the last session-meta row (last-wins) and keeps turn history intact", () => {
    const created = encodeSessionMeta(
      { id: "sess_a", title: "新会话", createdAt: 1234, workspaceRoot: "D:\\proj" },
      "2026-09-04T00:00:00.000Z",
    );
    const retitled = encodeSessionMeta(
      { id: "sess_a", title: "分析项目", createdAt: 1234, workspaceRoot: "D:\\proj", forkedFrom: { sessionId: "sess_b" } },
      "2026-09-04T01:00:00.000Z",
    );
    const turn = encodeTurnV2("t1", "2026-09-04T02:00:00.000Z", pair("问", "答"));
    const decoded = decodeTranscript(created + retitled + turn);
    expect(decoded.meta).toMatchObject({
      id: "sess_a",
      title: "分析项目",
      createdAt: 1234,
      workspaceRoot: "D:\\proj",
      forkedFrom: { sessionId: "sess_b" },
    });
    expect(decoded.history.map(text)).toEqual(["问", "答"]);
    // meta 行计入 validRecords（有内容的文件不再被判损坏），但不进历史。
    expect(decoded.validRecords).toBe(3);
  });

  it("a meta-only file is a created-but-never-chatted session, not corruption", () => {
    const decoded = decodeTranscript(
      encodeSessionMeta({ id: "sess_x", title: "新会话", createdAt: 1 }, "t0"),
    );
    expect(decoded.meta?.id).toBe("sess_x");
    expect(decoded.validRecords).toBe(1);
    expect(decoded.history).toEqual([]);
  });

  it("malformed meta rows are ignored, not fatal", () => {
    const raw = [
      JSON.stringify({ type: "session-meta", at: "t0", title: 42 }),
      encodeTurnV2("t1", "t1", pair("问", "答")),
    ].join("\n");
    const decoded = decodeTranscript(raw);
    expect(decoded.meta).toBeUndefined();
    expect(decoded.history.map(text)).toEqual(["问", "答"]);
  });

  it("跳过非对象行，保留损坏行两侧的元数据和历史", () => {
    const raw =
      encodeSessionMeta({ id: "s", title: "标题", createdAt: 1 }, "t0") +
      'null\n42\n"broken"\n[]\nfalse\n' +
      encodeTurnV2("t1", "t1", pair("问", "答"));
    const decoded = decodeTranscript(raw);
    expect(decoded.meta?.title).toBe("标题");
    expect(decoded.history.map(text)).toEqual(["问", "答"]);
    expect(decoded.validRecords).toBe(2);
  });
});

describe("legacy transcript decoding", () => {
  it("累计快照 + 重启独立片段 + 重复用户文本：每行只取本轮，无遗漏无重复", () => {
    const a = pair("你好", "答A");
    const b = pair("分析项目", "答B");
    const c = pair("插件有哪些", "答C");
    const d = pair("你好", "答D"); // 用户文本与第 1 轮相同，仍必须保留
    const raw = [
      JSON.stringify({ at: "t1", type: "turn", user: "你好", history: a }),
      JSON.stringify({ at: "t2", type: "turn", user: "分析项目", history: [...a, ...b] }),
      JSON.stringify({ at: "t3", type: "turn", user: "插件有哪些", history: c }), // restart fragment
      JSON.stringify({ at: "t4", type: "turn", user: "你好", history: [...c, ...d] }),
    ].join("\n");
    const decoded = decodeTranscript(raw);
    expect(decoded.validRecords).toBe(4);
    expect(decoded.history.map(text)).toEqual([
      "你好", "答A", "分析项目", "答B", "插件有哪些", "答C", "你好", "答D",
    ]);
  });

  it.each(["repeat", "unique", "legacy"])("并行调用交错时保留整批结果，下一步独立，编号 %s", (mode) => {
    const call = (invocationId: string) => ({
      type: "toolCall" as const, id: mode === "repeat" ? "same" : invocationId,
      ...(mode === "legacy" ? {} : { invocationId }), toolName: "Read", args: {},
    });
    const result = (invocationId: string) => ({
      type: "toolResult" as const, toolCallId: call(invocationId).id,
      ...(mode === "legacy" ? {} : { invocationId }), content: invocationId,
    });
    const previewRef = { key: `sha256:${"a".repeat(64)}`, mediaType: "image/png", byteLength: 1 };
    const messages: Message[] = [
      { role: "user", parts: [{ type: "text", text: "read" }] },
      { role: "assistant", parts: [
        call("slow"), call("denied"), result("denied"), call("fast"), result("fast"),
        { ...result("slow"), previewRef }, call("next"), result("next"), { type: "text", text: "done" },
      ] },
    ];
    const history = decodeTranscript(encodeTurnV2("t", "t", messages)).history;
    expect(history.map((m) => m.role)).toEqual(["user", "assistant", "user", "assistant", "user", "assistant"]);
    expect(history[1]?.parts).toEqual([call("slow"), call("denied"), call("fast")]);
    expect(history[2]?.parts).toEqual([{ ...result("slow"), previewRef }, result("denied"), result("fast")]);
    expect(history[3]?.parts).toEqual([call("next")]);
    expect(history[4]?.parts).toEqual([result("next")]);
  });

  it("回放只保留明确且与原错误标志一致的终态，损坏标记不影响原始内容", () => {
    const result = { type: "toolResult", toolCallId: "x", content: "cancelled" };
    const parts = canonicalizeHistory([{ role: "user", parts: [
      { ...result, isError: true, outcome: "aborted" }, { ...result, outcome: "success" },
      { ...result, isError: true, outcome: "success" }, { ...result, isError: false, outcome: "aborted" },
      { ...result, isError: true, outcome: "cancelled", previewRef: {} }, { ...result, isError: true },
    ] }])[0]!.parts;
    expect(parts.map(part => part.type === "toolResult" && part.outcome)).toEqual([
      "aborted", "success", undefined, undefined, undefined, undefined,
    ]);
    expect(parts.every(part => part.type === "toolResult" && part.content === "cancelled")).toBe(true);
  });

  it("无效或失败的预览降级为文字，不能把附带字节当成旧版独立图片", () => {
    const images = [{ mediaType: "image/png", data: "WQ==" }];
    const result = { type: "toolResult", toolCallId: "x", content: "read", images };
    const previewRef = { key: `sha256:${"a".repeat(64)}`, mediaType: "image/png", byteLength: 1 };
    const block = canonicalizeHistory([{ role: "user", parts: [
      { ...result, previewRef: {} }, { ...result, isError: true, previewRef }, { ...result, isError: true },
    ] }])[0]!;
    for (const part of block.parts.slice(0, 2)) {
      expect(part).toMatchObject({ content: "read" });
      expect(part).not.toHaveProperty("previewRef");
      expect(part).not.toHaveProperty("images");
    }
    expect(block.parts[2]).toMatchObject({ images });
  });

  it("UI 归并工具结果形状与 canonical 形状解码为同一逻辑轮", () => {
    const uiMessages: Message[] = [
      { role: "user", parts: [{ type: "text", text: "跑测试" }] },
      { role: "assistant", parts: [
        { type: "text", text: "执行" },
        { type: "toolCall", id: "c1", toolName: "Bash", args: { command: "npm test" } },
        { type: "toolResult", toolCallId: "c1", content: "ok", isError: false },
        { type: "text", text: "完成" },
      ] },
    ];
    const canonical = canonicalizeHistory(uiMessages);
    expect(canonical.map((m) => m.role)).toEqual(["user", "assistant", "user", "assistant"]);
    const raw = JSON.stringify({ at: "t", type: "turn", user: "跑测试", history: uiMessages });
    expect(decodeTranscript(raw).history.map((m) => m.role)).toEqual(["user", "assistant", "user", "assistant"]);
  });

  it("可解析但只有未完成 user 的 legacy 行不造空历史", () => {
    const raw = JSON.stringify({
      at: "t",
      type: "turn",
      user: "中断了",
      history: [{ role: "user", parts: [{ type: "text", text: "中断了" }] }],
    });
    const decoded = decodeTranscript(raw);
    expect(decoded.validRecords).toBe(1);
    expect(decoded.history).toEqual([]);
  });
});

describe("turn-v2 append-only protocol", () => {
  it("每条只含本轮，turnId 重复时按 last-wins 折叠（实时快照被终稿替换）", () => {
    const line1 = encodeTurnV2("turn-a", "t1", pair("问1", "答1"));
    const line2 = encodeTurnV2("turn-b", "t2", pair("问2", "答2"));
    const refreshed = encodeTurnV2("turn-b", "t3", pair("问2", "重复答2"));
    const decoded = decodeTranscript(line1 + line2 + refreshed);
    expect(decoded.history.map(text)).toEqual(["问1", "答1", "问2", "重复答2"]);
    // 轮位只有一个：刷新行替换先前的同轮内容，不产生重复轮。
    expect(decoded.routes.get("main")?.turnIds).toEqual(["turn-a", "turn-b"]);
  });
});

describe("completion metadata transcript compatibility", () => {
  it("仅在请求回放时保留没有输出内容的计费轮次，路由消息不变", () => {
    const completion = { finishReason: "stop" as const, aborted: false, usage: { inputTokens: 50, outputTokens: 0 } };
    const raw = encodeTurnV2("t1", "t1", [{ role: "user", parts: [{ type: "text", text: "首问" }] }], completion)
      + encodeTurnV2("t2", "t2", [], completion)
      + encodeTurnV2("t3", "t3", [], { finishReason: "aborted", aborted: true });
    const plain = decodeTranscript(raw);
    const replay = decodeTranscript(raw, { includeUsageOnlyReplies: true });
    expect(plain.history.map(text)).toEqual(["首问"]);
    expect(replay.routes).toEqual(plain.routes);
    expect(replay.history.map((m) => m.completion)).toEqual([undefined, completion, completion]);
    expect(replay.mainTurnStarts).toEqual(new Set([0, 2]));
  });

  it("keeps legacy rows readable and persists only the sanitized optional completion", () => {
    const legacy = encodeTurnV2("legacy", "t1", pair("旧问", "旧答"));
    const completion = {
      providerId: "provider-safe",
      modelId: "model-safe",
      finishReason: "stop" as const,
      usage: { inputTokens: 3, outputTokens: 5, totalTokens: 8 },
      aborted: false,
      responseId: "resp_opaque",
    };
    const next = encodeTurnV2("next", "t2", pair("新问", "新答"), completion);

    const decoded = decodeTranscript(legacy + next);
    expect(decoded.history.map(text)).toEqual(["旧问", "旧答", "新问", "新答"]);
    const nextRecord = JSON.parse(next);
    expect(nextRecord.completion).toEqual(completion);
    expect(JSON.stringify(nextRecord.completion)).not.toContain("rawFinishReason");
    expect(JSON.stringify(nextRecord.completion)).not.toContain("api-key");
    expect(JSON.stringify(nextRecord.completion)).not.toContain("toolArgs");
  });
});

const v3 = (over: Partial<TurnRecordV3> & { turnId: string; routeId: string }): string =>
  encodeTurnV3({
    at: "t0",
    eventId: "event-0",
    parentTurnId: null,
    checkpointId: "cp-0",
    messages: pair("问", "答"),
    ...over,
  });

describe("turn-v3 route-aware decoding", () => {
  it("reads v2 as main route and preserves v3 route ancestry", () => {
    const v2Line = encodeTurnV2("old-turn", "t1", pair("问1", "答1"));
    const v3ChildRouteLine = v3({
      at: "t2",
      eventId: "event-1",
      turnId: "child-turn",
      routeId: "child",
      parentTurnId: "old-turn",
      checkpointId: "cp-1",
    });
    const decoded = decodeTranscript(v2Line + v3ChildRouteLine);
    expect(decoded.routes.get("main")?.turnIds).toEqual(["old-turn"]);
    expect(decoded.routes.get("child")?.parentTurnId).toBe("old-turn");
    expect(decoded.routes.get("child")?.turnIds).toEqual(["child-turn"]);
  });

  it("merges v3 main-route turns with v2 turns; child-route turns stay out of main history", () => {
    const raw =
      encodeTurnV2("old-turn", "t1", pair("问1", "答1")) +
      v3({ at: "t2", eventId: "e1", turnId: "new-turn", routeId: "main", checkpointId: "cp-1", messages: pair("问2", "答2") }) +
      v3({ at: "t3", eventId: "e2", turnId: "child-turn", routeId: "child", parentTurnId: "new-turn", messages: pair("子问", "子答") });
    const decoded = decodeTranscript(raw);
    expect(decoded.routes.get("main")?.turnIds).toEqual(["old-turn", "new-turn"]);
    expect(decoded.routes.get("child")?.parentTurnId).toBe("new-turn");
    expect(decoded.history.map(text)).toEqual(["问1", "答1", "问2", "答2"]);
  });

  it("exposes each route's own messages so a route session can seed from its file", () => {
    const raw =
      v3({ at: "t1", eventId: "e1", turnId: "c-1", routeId: "child", messages: pair("子问1", "子答1") }) +
      v3({ at: "t2", eventId: "e2", turnId: "c-2", routeId: "child", parentTurnId: "c-1", messages: pair("子问2", "子答2") }) +
      v3({ at: "t3", eventId: "e3", turnId: "other-1", routeId: "child2", messages: pair("另问", "另答") });
    const decoded = decodeTranscript(raw);
    expect(decoded.routes.get("child")?.messages.map(text)).toEqual([
      "子问1", "子答1", "子问2", "子答2",
    ]);
    expect(decoded.routes.get("child2")?.messages.map(text)).toEqual(["另问", "另答"]);
    // Route messages never leak into the main history.
    expect(decoded.history).toEqual([]);
  });

  it("restores multi-level ancestry through the parentTurnId chain", () => {
    const raw =
      v3({ at: "t1", eventId: "e1", turnId: "t-main-2", routeId: "main" }) +
      v3({ at: "t2", eventId: "e2", turnId: "t-a", routeId: "route-a", parentTurnId: "t-main-2" }) +
      v3({ at: "t3", eventId: "e3", turnId: "t-b", routeId: "route-b", parentTurnId: "t-a" });
    const decoded = decodeTranscript(raw);
    expect(decoded.routes.get("route-a")?.parentTurnId).toBe("t-main-2");
    expect(decoded.routes.get("route-b")?.parentTurnId).toBe("t-a");
    expect(decoded.history.map(text)).toEqual(["问", "答"]);
  });

  it("round-trips an encoded v3 record through decode", () => {
    const messages: Message[] = [
      { role: "user", parts: [{ type: "text", text: "跑" }] },
      { role: "assistant", parts: [{ type: "toolCall", id: "c1", toolName: "Bash", args: { command: "npm test" } }] },
      { role: "user", parts: [{ type: "toolResult", toolCallId: "c1", content: "ok", isError: false }] },
    ];
    const line = v3({ at: "t9", eventId: "e9", turnId: "turn-9", routeId: "main", messages });
    const decoded = decodeTranscript(line);
    expect(decoded.validRecords).toBe(1);
    expect(decoded.routes.get("main")?.turnIds).toEqual(["turn-9"]);
    expect(decoded.history).toHaveLength(3);
    expect(decoded.lastAt).toBe("t9");
  });
});

describe("context-usage rows", () => {
  it("context-usage 行解码 last-wins", () => {
    const row1 = encodeContextUsage(
      { inputTokens: 100, breakdown: { systemPrompt: 60, skills: 0, systemTools: 20, mcpTools: 0, messages: 20, other: 0 }, cache: { inputTokens: 100, cachedInputTokens: 50 }, modelId: "m" },
      "2026-09-04T10:00:00.000Z",
    );
    const row2 = encodeContextUsage(
      { inputTokens: 200, breakdown: { systemPrompt: 60, skills: 10, systemTools: 20, mcpTools: 10, messages: 90, other: 10 }, cache: { inputTokens: 300, cachedInputTokens: 150 }, modelId: "m" },
      "2026-09-04T10:01:00.000Z",
    );
    const decoded = decodeTranscript(`${row1}${row2}`);
    expect(decoded.contextUsage?.inputTokens).toBe(200);
    expect(decoded.contextUsage?.cache.cachedInputTokens).toBe(150);
  });

  it("损坏的 context-usage 行被忽略（validRecords 计入既有语义）", () => {
    const decoded = decodeTranscript(`{"type":"context-usage","snapshot":{"inputTokens":"x"}}\n`);
    expect(decoded.contextUsage).toBeUndefined();
  });

  const sample = {
    inputTokens: 100, breakdown: { systemPrompt: 60, skills: 0, systemTools: 20, mcpTools: 0, messages: 20, other: 0 },
    cache: { inputTokens: 100, cachedInputTokens: 50, coverage: { version: 1, reported: 1, requests: 2 } },
    contextWindow: 1000, modelId: "model",
  };
  const row = (snapshot: unknown) => JSON.stringify({ type: "context-usage", snapshot }) + "\n";

  it.each([
    { version: 2, reported: 1, requests: 1 },
    { version: 1, reported: 2, requests: 1 },
    { version: 1, reported: 1, requests: 1, invalid: 1 },
    { version: 1, reported: 1, requests: 1, legacy: true },
    { version: 1, reported: -1 }, { version: 1, reported: 0 }, { version: 1, requests: "1" },
  ])("损坏的覆盖元数据 %j 降级到没有覆盖证据的旧数字，仍可还原容量", coverage => {
    const snapshot = { ...sample, cache: { ...sample.cache, coverage } };
    expect(decodeTranscript(row(snapshot)).contextUsage).toEqual({
      ...sample, cache: { inputTokens: 100, cachedInputTokens: 50 },
    });
  });

  it("超出输入的缓存数字不能成为可信分母，未知字段不能通过转录进入快照", () => {
    const snapshot = { ...sample, cache: { ...sample.cache, cachedInputTokens: 101 } };
    expect(decodeTranscript(row(snapshot)).contextUsage).toEqual({
      ...sample, cache: { inputTokens: 100, cachedInputTokens: 101 },
    });
    const extra = { privateValue: "unused" };
    const noisy = {
      ...sample, ...extra, breakdown: { ...sample.breakdown, ...extra },
      cache: { ...sample.cache, ...extra, coverage: { ...sample.cache.coverage, ...extra } },
    };
    expect(decodeTranscript(row(noisy)).contextUsage).toEqual(sample);
  });

  it.each([
    { cacheOnly: "yes" }, { cacheOnly: true }, { inputTokens: -1 },
    { inputTokens: Number.MAX_SAFE_INTEGER + 1 }, { breakdown: [] },
    { breakdown: { ...sample.breakdown, messages: -1 } },
  ])("损坏的容量或内部标记 %j 不覆盖上一次有效快照", invalid => {
    const decoded = decodeTranscript(row(sample) + row({ ...sample, ...invalid }));
    expect(decoded.contextUsage).toEqual(sample);
    expect(decoded.validRecords).toBe(1);
  });
});

describe("unknown part preservation", () => {
  it("keeps unknown legal parts on the message instead of dropping them (v3)", () => {
    const raw =
      JSON.stringify({
        at: "t1",
        type: "turn-v3",
        eventId: "e1",
        turnId: "turn-x",
        routeId: "main",
        parentTurnId: null,
        checkpointId: "cp-1",
        messages: [
          { role: "user", parts: [{ type: "text", text: "附件" }, { type: "attachment", ref: "file://a.png" }] },
          { role: "assistant", parts: [{ type: "text", text: "收到" }, { type: "attachment", ref: "file://b.png" }] },
        ],
      }) + "\n";
    const decoded = decodeTranscript(raw);
    expect(decoded.history).toHaveLength(2);
    const [userMessage, assistantMessage] = decoded.history;
    expect(userMessage.parts).toEqual([{ type: "text", text: "附件" }]);
    expect(userMessage.preservedParts).toEqual([{ type: "attachment", ref: "file://a.png" }]);
    // 未来 part 不得被误归为 tool part：assistant 不因此拆出 user 结果块
    expect(decoded.history.map((m) => m.role)).toEqual(["user", "assistant"]);
    expect(assistantMessage.parts.map((p) => p.type)).toEqual(["text"]);
    expect(assistantMessage.preservedParts).toEqual([{ type: "attachment", ref: "file://b.png" }]);
  });

  it("keeps unknown parts of legacy v2 rows readable too", () => {
    const raw =
      JSON.stringify({
        at: "t1",
        type: "turn-v2",
        turnId: "old-turn",
        messages: [{ role: "assistant", parts: [{ type: "futureThing", id: 7 }, { type: "text", text: "答" }] }],
      }) + "\n";
    const decoded = decodeTranscript(raw);
    expect(decoded.history).toHaveLength(1);
    expect(decoded.history[0]?.parts.map((p) => p.type)).toEqual(["text"]);
    expect(decoded.history[0]?.preservedParts).toEqual([{ type: "futureThing", id: 7 }]);
  });

  it("round-trips preserved parts through canonicalizeHistory without aliasing", () => {
    const source = [
      {
        role: "assistant",
        parts: [
          { type: "text", text: "答" },
          { type: "attachment", ref: "file://c.png" },
        ],
      },
    ];
    const canonical = canonicalizeHistory(source);
    expect(canonical[0]?.preservedParts).toEqual([{ type: "attachment", ref: "file://c.png" }]);
    const encoded = v3({ turnId: "turn-p", routeId: "main", messages: canonical });
    const decodedAgain = decodeTranscript(encoded);
    expect(decodedAgain.history[0]?.preservedParts).toEqual([{ type: "attachment", ref: "file://c.png" }]);
  });
});

describe("attachment parts (content-ref form)", () => {
  const validAttachment = {
    type: "attachment" as const,
    name: "shot.png",
    source: { key: `sha256:${"1".repeat(64)}`, mediaType: "image/png", byteLength: 10, estimatedTokens: 4 },
    representations: [
      { kind: "image", content: { key: `sha256:${"2".repeat(64)}`, mediaType: "image/png", byteLength: 10 } },
    ],
  };

  it("valid attachment parts decode into canonical parts and round-trip", () => {
    const raw =
      JSON.stringify({
        at: "t1",
        type: "turn-v3",
        eventId: "e1",
        turnId: "turn-a",
        routeId: "main",
        parentTurnId: null,
        checkpointId: "cp-1",
        messages: [{ role: "user", parts: [{ type: "text", text: "看图" }, validAttachment] }],
      }) + "\n";
    const decoded = decodeTranscript(raw);
    expect(decoded.history[0]?.parts.map((part) => part.type)).toEqual(["text", "attachment"]);
    const encoded = v3({ turnId: "turn-a", routeId: "main", messages: decoded.history });
    const again = decodeTranscript(encoded);
    expect(again.history[0]?.parts[1]).toEqual(validAttachment);
  });

  it("malformed attachment parts fall back to preserved, never pose as legal", () => {
    const forged = { type: "attachment", name: "x", source: { key: "md5:zz", mediaType: "x", byteLength: 1 }, representations: [] };
    const raw =
      JSON.stringify({
        at: "t1",
        type: "turn-v3",
        eventId: "e1",
        turnId: "turn-b",
        routeId: "main",
        parentTurnId: null,
        checkpointId: "cp-1",
        messages: [{ role: "user", parts: [forged] }],
      }) + "\n";
    const decoded = decodeTranscript(raw);
    expect(decoded.history[0]?.parts).toEqual([]);
    expect(decoded.history[0]?.preservedParts).toEqual([forged]);
  });

  it("attachment-only user turn starts a logical turn (spec §11)", () => {
    const raw =
      JSON.stringify({
        at: "t1",
        type: "turn-v3",
        eventId: "e1",
        turnId: "turn-c",
        routeId: "main",
        parentTurnId: null,
        checkpointId: "cp-1",
        messages: [
          { role: "user", parts: [{ type: "text", text: "第一轮" }] },
          { role: "assistant", parts: [{ type: "text", text: "答" }] },
          { role: "user", parts: [validAttachment] },
        ],
      }) + "\n";
    const decoded = decodeTranscript(raw);
    // 附件-only 用户消息独立成轮（logicalTurns 仅用于 legacy 记录；此处验证
    // canonical parts 保留附件）。
    expect(decoded.history).toHaveLength(3);
    expect(decoded.history[2]?.parts[0]?.type).toBe("attachment");
  });
});

describe("turn-delta incremental rows", () => {
  const completion = {
    providerId: "test",
    modelId: "m",
    finishReason: "stop" as const,
    aborted: false,
    usage: { inputTokens: 1, outputTokens: 2, totalTokens: 3 },
  };
  const at = "2026-09-23T00:00:00.000Z";

  it("快照、分支和收尾增量保留用量完整性，旧记录不补标记", () => {
    const partial = { ...completion, usageIncomplete: true };
    const complete = { ...completion, usageIncomplete: false };
    const raw = encodeTurnV2("legacy", at, pair("问", "答"), completion)
      + encodeTurnV2("partial", at, pair("问", "答"), partial)
      + v3({ turnId: "child", routeId: "child", completion: partial })
      + v3({ turnId: "confirmed", routeId: "main", completion: complete })
      + encodeTurnV2("delta", at, pair("问", "答"))
      + encodeTurnDelta({ at, seq: 0, turnId: "delta", routeId: "main", appended: [], completion: partial })
      + encodeTurnV2("empty", at, [], partial);
    const decoded = decodeTranscript(raw, { includeUsageOnlyReplies: true });
    const completions = decoded.history.filter((message) => message.role === "assistant").map((message) => message.completion);
    expect(completions).toStrictEqual([completion, partial, complete, partial, partial]);
    expect(decoded.routes.get("child")!.messages.at(-1)!.completion).toStrictEqual(partial);
  });

  it.each([null, "0", false, [], {}, NaN, Infinity])("损坏的缓存用量不能按未上报的零缓存计价 %#", (cachedInputTokens) => {
    const record = JSON.parse(encodeTurnV2("invalid", at, pair("问", "答"), completion));
    record.completion.usage.cachedInputTokens = cachedInputTokens;
    record.completion.usageIncomplete = false;
    const decoded = decodeTranscript(JSON.stringify(record));
    expect(decoded.history.at(-1)?.completion).toEqual({ ...completion, usageIncomplete: true });
  });

  it.each([null, 0, "", "false", {}])("损坏的完整性标记按缺失处理，仍保留有效计数 %#", (flag) => {
    const record = JSON.parse(encodeTurnV2("bad", at, pair("问", "答"), completion));
    record.completion.usageIncomplete = flag;
    expect(decodeTranscript(JSON.stringify(record)).history.at(-1)?.completion).toStrictEqual({
      ...completion, usageIncomplete: true,
    });
  });

  it("按折叠后的主路由历史记录非空轮次起点，跳过子路由和被清空的轮次", () => {
    const reply = (text: string): Message => ({ role: "assistant", parts: [{ type: "text", text }] });
    const raw =
      JSON.stringify({ type: "turn", user: "旧问", history: pair("旧问", "旧答") }) + "\n" +
      encodeTurnV2("t1", at, pair("问", "临时回复")) +
      v3({ turnId: "t2", routeId: "main", messages: pair("问2", "答2") }) +
      encodeTurnV2("t1", at, [{ role: "user", parts: [{ type: "text", text: "问" }] }]) +
      encodeTurnDelta({ at, seq: 0, turnId: "t1", routeId: "main", appended: [reply("答")] }) +
      encodeTurnDelta({ at, seq: 1, turnId: "t1", routeId: "main", appended: [reply("补充")] }) +
      encodeTurnDelta({ at, seq: 0, turnId: "t3", routeId: "main", appended: [reply("重试")] }) +
      v3({ turnId: "t4", routeId: "child" }) +
      encodeTurnV2("t5", at, pair("消失", "消失")) +
      encodeTurnV2("t5", at, []);

    const decoded = decodeTranscript(raw);
    expect(decoded.history.map(text)).toEqual(["旧问", "旧答", "问", "答", "补充", "问2", "答2", "重试"]);
    expect(decoded.mainTurnStarts).toEqual(new Set([2, 5, 7]));
    expect([...decoded.mainMessageTurns]).toEqual([[2, "t1"], [3, "t1"], [4, "t1"], [5, "t2"], [6, "t2"], [7, "t3"]]);
  });

  it("folds prompt snapshot + reset snapshot + deltas + closing delta into one turn", () => {
    const raw =
      encodeTurnV2("t1", at, [{ role: "user", parts: [{ type: "text", text: "读一下" }] }]) +
      encodeTurnV2("t1", at, [
        { role: "user", parts: [{ type: "text", text: "读一下" }] },
        { role: "assistant", parts: [{ type: "toolCall", id: "c1", toolName: "Read", args: { path: "a" } }] },
      ]) +
      encodeTurnDelta({
        at,
        seq: 0,
        turnId: "t1",
        routeId: "main",
        appended: [
          { role: "user", parts: [{ type: "toolResult", toolCallId: "c1", content: "内容" }] },
          { role: "assistant", parts: [{ type: "text", text: "读完了" }] },
        ],
        completion,
      });
    const decoded = decodeTranscript(raw);
    expect(decoded.history.map((m) => m.role)).toEqual(["user", "assistant", "user", "assistant"]);
    expect(text(decoded.history[1]!)).toBe("");
    expect(decoded.history[1]!.parts[0]).toMatchObject({ type: "toolCall", toolName: "Read" });
    expect(text(decoded.history[3]!)).toBe("读完了");
    // completion 挂到该轮最后一个 assistant 块。
    expect(decoded.history[3]!.completion).toMatchObject({ finishReason: "stop" });
    expect(decoded.history[1]!.completion).toBeUndefined();
    expect(decoded.routes.get("main")!.turnIds).toEqual(["t1"]);
  });

  it("deltas append after their slot's snapshot; a later snapshot resets the accumulation (crash replay)", () => {
    const raw =
      encodeTurnV2("t1", at, pair("问", "答一")) +
      encodeTurnDelta({ at, seq: 0, turnId: "t1", routeId: "main", appended: [{ role: "assistant", parts: [{ type: "text", text: "追加" }] }] }) +
      encodeTurnV2("t1", at, pair("问", "答二"));
    const decoded = decodeTranscript(raw);
    expect(decoded.history.map(text)).toEqual(["问", "答二"]);
  });

  it("a delta row without completion never clears a previously recorded completion", () => {
    const raw =
      encodeTurnV2("t1", at, pair("问", "答"), completion) +
      encodeTurnDelta({ at, seq: 0, turnId: "t1", routeId: "main", appended: [] });
    const decoded = decodeTranscript(raw);
    expect(decoded.history.at(-1)!.completion).toMatchObject({ finishReason: "stop" });
  });

  it("route-scoped deltas feed the route map without leaking into main history", () => {
    const raw = encodeTurnDelta({
      at,
      seq: 0,
      turnId: "tr-1",
      routeId: "route_child",
      appended: pair("子任务", "子答"),
      completion,
    });
    const decoded = decodeTranscript(raw);
    expect(decoded.history).toEqual([]);
    expect(decoded.routes.get("route_child")).toMatchObject({ routeId: "route_child", turnIds: ["tr-1"] });
    expect(decoded.routes.get("route_child")!.messages.map(text)).toEqual(["子任务", "子答"]);
    expect(decoded.routes.get("route_child")!.messages.at(-1)!.completion).toMatchObject({ finishReason: "stop" });
  });

  it("malformed delta rows are ignored, not fatal", () => {
    const raw = [
      JSON.stringify({ type: "turn-delta", at, routeId: "main", appended: [] }),
      JSON.stringify({ type: "turn-delta", at, turnId: "t1", appended: [] }),
      JSON.stringify({ type: "turn-delta", at, turnId: "t1", routeId: "main", appended: "nope" }),
      encodeTurnV2("t1", at, pair("问", "答")),
    ].join("\n");
    const decoded = decodeTranscript(raw);
    expect(decoded.history.map(text)).toEqual(["问", "答"]);
    expect(decoded.validRecords).toBe(1);
  });

  it("identical duplicate delta lines stay idempotent (crash re-append), distinct seq keeps repeats distinct", () => {
    const delta = encodeTurnDelta({
      at,
      seq: 0,
      turnId: "t1",
      routeId: "main",
      appended: [{ role: "assistant", parts: [{ type: "text", text: "追加" }] }],
    });
    const decoded = decodeTranscript(encodeTurnV2("t1", at, pair("问", "答")) + delta + delta);
    expect(decoded.history.map(text)).toEqual(["问", "答", "追加"]);

    const repeated = encodeTurnDelta({
      at,
      seq: 1,
      turnId: "t1",
      routeId: "main",
      appended: [{ role: "assistant", parts: [{ type: "text", text: "追加" }] }],
    });
    const decoded2 = decodeTranscript(encodeTurnV2("t1", at, pair("问", "答")) + delta + repeated);
    expect(decoded2.history.map(text)).toEqual(["问", "答", "追加", "追加"]);
  });
});

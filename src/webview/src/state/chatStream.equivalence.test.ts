import { describe, expect, it } from "vitest";
import { appendText, type ChatMessage, type ChatPermissionEvent } from "../../../shared/ipc";
import { confirmedParts } from "./chatAutomation";
import { endsWithReply, initialChatStreamState, reduceChatStream, type ChatStreamAction, type ChatStreamState } from "./chatStream";

// 独立验收 oracle：位置缓存优化后的归约器（reduceChatStream）在内容、流式标志、
// 完成/错误元数据上必须与朴素规格（逐事件按 id find/map 全量遍历）逐条一致。
// 证明性能优化没有漏事件、没有减少内容、没有延迟最终结果（B5-3）。
// 朴素规格只覆盖被优化改写的动作族（delta/thinking/tool/done/error/confirm-reply）；
// load/reset/permission 等仍由真实归约器在两侧同步驱动，提供真实上下文。

function appendThinking(parts: ChatMessage["parts"], delta: string): ChatMessage["parts"] {
  const last = parts[parts.length - 1];
  if (last?.type === "thinking") {
    const next = [...parts];
    next[next.length - 1] = { type: "thinking", text: last.text + delta };
    return next;
  }
  return [...parts, { type: "thinking", text: delta }];
}

function naivePatch(messages: ChatStreamState["messages"], id: string, patch: (m: ChatStreamState["messages"][number]) => ChatStreamState["messages"][number]) {
  return messages.map(m => (m.id === id ? patch(m) : m));
}

/** 朴素规格：完全按 id 全量遍历，不借用任何位置缓存。 */
function reference(state: ChatStreamState, action: ChatStreamAction): ChatStreamState {
  switch (action.type) {
    case "delta":
    case "thinking":
    case "tool": {
      let messages = state.messages;
      if (!messages.some(m => m.id === action.messageId)) {
        const reply: ChatStreamState["messages"][number] = {
          id: action.messageId, role: "assistant", parts: [], createdAt: action.at, streaming: true,
        };
        const index = state.queuedOrder?.indexOf(action.messageId) ?? -1;
        const previous = index > 0 ? state.queuedOrder![index - 1] : undefined;
        const prompt = previous === undefined ? -1 : messages.findIndex(m => m.id === previous && m.role === "user");
        const insert = prompt < 0 ? messages.length : prompt + 1;
        messages = [...messages.slice(0, insert), reply, ...messages.slice(insert)];
      }
      const patched = naivePatch(messages, action.messageId, m => ({
        ...m, streaming: true,
        parts: action.type === "tool" ? [...m.parts, action.part]
          : action.type === "thinking" ? appendThinking(m.parts, action.delta) : appendText(m.parts, action.delta),
      }));
      return { ...state, streaming: true, messages: patched };
    }
    case "done":
    case "error": {
      const keep = (card: ChatPermissionEvent | NonNullable<ChatStreamState["question"]>) =>
        action.independentRequests || card.messageId !== action.messageId || !endsWithReply(card);
      return {
        ...state,
        localSubmissions: undefined,
        streaming: state.messages.some(m => m.id !== action.messageId && m.role === "assistant" && m.streaming),
        pendingPermissions: state.pendingPermissions.filter(keep),
        question: state.question && keep(state.question) ? state.question : null,
        messages: naivePatch(state.messages, action.messageId, m => ({
          ...m, streaming: false,
          ...(action.type === "error" ? { streamFailed: true, parts: appendText(m.parts, `\n\n⚠ ${action.error}`) }
            : action.completion ? { completion: action.completion } : {}),
        })),
      };
    }
    case "confirm-reply":
      return {
        ...state,
        messages: naivePatch(state.messages, action.message.id, m =>
          m.role !== "assistant" || m.streaming || ((m as { streamFailed?: boolean }).streamFailed && action.error === undefined)
            ? m : { ...m, parts: confirmedParts(m, action.message, action.error) }),
      };
    default:
      return reduceChatStream(state, action);
  }
}

const OPTIMIZED = new Set(["delta", "thinking", "tool", "done", "error", "confirm-reply"]);

/** 内容签名：逐条 id/role/streaming/parts/completion/streamFailed，忽略引用与权限草稿。 */
function signature(state: ChatStreamState) {
  return {
    streaming: state.streaming,
    messages: state.messages.map(m => ({
      id: m.id, role: m.role, streaming: m.streaming ?? false,
      parts: m.parts, completion: m.completion ?? null, streamFailed: (m as { streamFailed?: boolean }).streamFailed ?? false,
    })),
  };
}

const user = (id: string): ChatMessage => ({ id, role: "user", createdAt: 1, parts: [{ type: "text", text: "prompt " + id }] });
const call = (id: string) => ({ type: "toolCall" as const, id, invocationId: id, toolName: "Read", args: { path: id + ".ts" } });
const receipt = (id: string) => ({ type: "toolResult" as const, toolCallId: id, invocationId: id, content: "ok " + id, isError: false });

/** 确定性伪随机：同一 seed 永远产生同一序列，便于复现。 */
function rng(seed: number) {
  let value = seed >>> 0;
  return () => {
    value = (value * 1664525 + 1013904223) >>> 0;
    return value / 0x100000000;
  };
}

function runSequence(seed: number, steps: number, ids: string[], load: ChatMessage[]) {
  const random = rng(seed);
  let actual = reduceChatStream(initialChatStreamState, { type: "load", messages: load });
  let expected = reference(initialChatStreamState, { type: "load", messages: load });
  const pick = <T,>(list: T[]) => list[Math.floor(random() * list.length)]!;
  for (let step = 0; step < steps; step++) {
    const id = pick(ids);
    const roll = random();
    let action: ChatStreamAction;
    if (roll < 0.4) action = { type: "delta", messageId: id, delta: pick(["a", "bb", "\n", "中文", " "]), at: step };
    else if (roll < 0.6) action = { type: "thinking", messageId: id, delta: pick(["t", "推理", " ", "x"]), at: step };
    else if (roll < 0.78) action = { type: "tool", messageId: id, part: random() < 0.5 ? call("c" + step) : receipt("c" + Math.max(0, step - 1)), at: step };
    else if (roll < 0.9) action = { type: "done", messageId: id, completion: { finishReason: "stop", aborted: false } };
    else action = { type: "error", messageId: id, error: "boom " + step };
    actual = reduceChatStream(actual, action);
    expected = reference(expected, action);
    if (OPTIMIZED.has(action.type)) {
      expect(signature(actual)).toEqual(signature(expected));
    }
  }
  return actual;
}

describe("chatStream 位置缓存优化与朴素规格的内容等价", () => {
  it("单条回复 900 次混合增量后正文、思考、工具与完成态逐条一致", () => {
    const final = runSequence(7, 900, ["reply"], [user("u1")]);
    const reply = final.messages.find(m => m.id === "reply")!;
    expect(reply.streaming).toBe(false);
    expect(reply.parts.length).toBeGreaterThan(0);
    // 最终结果未被延迟：done/error 已落定 streaming=false。
    expect(final.streaming).toBe(false);
  });

  it("多条回复交替增量、同号旧消息与重发截断下仍逐条一致", () => {
    const load = [user("u1"), { id: "a", role: "assistant", createdAt: 1, parts: [] } as ChatMessage,
      { id: "a", role: "assistant", createdAt: 1, parts: [{ type: "text", text: "old" }] } as ChatMessage, user("u2")];
    let actual = reduceChatStream(initialChatStreamState, { type: "load", messages: load });
    let expected = reference(initialChatStreamState, { type: "load", messages: load });
    const actions: ChatStreamAction[] = [
      { type: "delta", messageId: "a", delta: "A", at: 1 },
      { type: "thinking", messageId: "b", delta: "B", at: 2 },
      { type: "delta", messageId: "a", delta: "C", at: 3 },
      { type: "tool", messageId: "a", part: call("x"), at: 4 },
      { type: "done", messageId: "a" },
      { type: "resend-local", messageId: "a", message: user("u3") },
      { type: "delta", messageId: "a", delta: "New", at: 6 },
      { type: "error", messageId: "b", error: "late" },
      { type: "confirm-reply", message: { id: "a", role: "assistant", createdAt: 1, parts: [{ type: "text", text: "New" }] } },
    ];
    for (const action of actions) {
      actual = reduceChatStream(actual, action);
      expected = reference(expected, action);
      if (OPTIMIZED.has(action.type)) expect(signature(actual)).toEqual(signature(expected));
    }
  });

  it.each([1, 2, 3, 42, 100, 2024])("随机序列 seed=%i 全程内容等价（含 done/error 收尾）", seed => {
    runSequence(seed, 400, ["a", "b", "c"], [user("u1"), user("u2")]);
  });

  it("空增量与未知编号收尾不改变内容，与朴素规格一致", () => {
    let actual = reduceChatStream(initialChatStreamState, { type: "delta", messageId: "a", delta: "hello", at: 1 });
    let expected = reference(initialChatStreamState, { type: "delta", messageId: "a", delta: "hello", at: 1 });
    for (const action of [
      { type: "delta", messageId: "a", delta: "", at: 2 },
      { type: "done", messageId: "ghost" },
      { type: "error", messageId: "ghost", error: "x" },
    ] as ChatStreamAction[]) {
      actual = reduceChatStream(actual, action);
      expected = reference(expected, action);
      expect(signature(actual)).toEqual(signature(expected));
    }
    expect(actual.messages.find(m => m.id === "a")!.parts).toEqual([{ type: "text", text: "hello" }]);
  });
});
import { describe, expect, it } from "vitest";
import type { ChatMessage, SessionCostEstimate } from "../../../../shared/ipc";
import { initialChatStreamState, reduceChatStream } from "../../state/chatStream";
import { projectChatCost, sessionCostAmount } from "./costPresentation";

const paid: SessionCostEstimate = {
  turns: [{ messageId: "priced", status: "priced", amount: 0.00225 }],
  totalTurns: 1,
  pricedTurns: 1,
  amount: 0.00225,
};
const legacy: ChatMessage = {
  id: "legacy", role: "assistant", createdAt: 1,
  parts: [
    { type: "toolResult", toolCallId: "read", content: "ok", isError: false },
    { type: "text", text: "Done" },
  ],
};

describe("projectChatCost", () => {
  const empty: SessionCostEstimate = { turns: [], totalTurns: 0, pricedTurns: 0 };

  it("仅有旧终答时按 ID 计入覆盖分母，不补造用量或金额", () => {
    const view = projectChatCost([legacy, legacy, { ...legacy, id: "second" }], empty, false);
    expect(view.summary).toEqual({ turns: [], pricedTurns: 0, totalTurns: 2 });
    expect(sessionCostAmount(view.summary!)).toBe("cost.usageUnavailable");
    expect(view.byMessage.size).toBe(2);
    expect(empty).toEqual({ turns: [], totalTurns: 0, pricedTurns: 0 });
  });

  it("未返回估算、已有新完成记录等待刷新或分叉副本均不推断旧会话总计", () => {
    expect(projectChatCost([legacy], undefined, false).summary).toBeUndefined();
    const recent: ChatMessage = { ...legacy, id: "recent", completion: { finishReason: "stop", aborted: false } };
    expect(projectChatCost([legacy, recent], empty, false).summary).toBeUndefined();
    expect(projectChatCost([legacy], empty, true).summary).toBe(empty);
    expect(sessionCostAmount(empty)).toBe("cost.noNewCalls");
  });

  it("错误提示、损坏告知、纯思考和工具前说明都不是旧终答", () => {
    const partial = reduceChatStream(initialChatStreamState, { type: "delta", messageId: "failed", delta: "部分回复", at: 1 });
    const failed = reduceChatStream(partial, { type: "error", messageId: "failed", error: "interrupted" });
    const view = projectChatCost([
      ...failed.messages,
      { ...legacy, id: "msg_corrupt_notice" },
      { ...legacy, id: "thinking", parts: [{ type: "thinking", text: "分析" }] },
      { ...legacy, id: "tool", parts: [{ type: "text", text: "正在查询" }, { type: "toolCall", id: "read", toolName: "Read", args: {} }] },
    ], empty, false);
    expect(view.byMessage.size).toBe(0);
    expect(view.summary).toBeUndefined();
  });

  it("有显式零金额的新旧混合会话仍显示已计价的零", () => {
    const free: SessionCostEstimate = { ...paid, amount: 0, turns: [{ ...paid.turns[0]!, amount: 0 }] };
    const view = projectChatCost([legacy, { ...legacy, id: "priced" }], free, false);
    expect(view.summary).toMatchObject({ totalTurns: 2, pricedTurns: 1, amount: 0 });
    expect(sessionCostAmount(view.summary!)).toBe("0");
  });

  it("工具后的旧终答按消息编号只补一轮，不改变原金额与已计价数", () => {
    const view = projectChatCost([legacy, legacy, { ...legacy, id: "priced" }], paid, false);
    expect(view.summary).toMatchObject({ totalTurns: 2, pricedTurns: 1, amount: 0.00225 });
    expect(view.byMessage.get("priced")?.cost).toBe(paid.turns[0]);
    expect(view.byMessage.get("legacy")).toEqual({
      cost: { messageId: "legacy", status: "unavailable", editable: false }, unavailableReason: "usage",
    });
    expect(paid.totalTurns).toBe(1);
  });

  it("用户消息、空白文本和分叉副本都不产生补充行", () => {
    const view = projectChatCost([
      { ...legacy, role: "user" },
      { ...legacy, id: "blank", parts: [{ type: "text", text: "  " }] },
    ], paid, false);
    expect(view.byMessage.size).toBe(1);
    expect(view.summary).toBe(paid);
    const fork = projectChatCost([legacy], paid, true);
    expect(fork.byMessage.has(legacy.id)).toBe(false);
    expect(fork.summary).toBe(paid);
  });
});

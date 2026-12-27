import { describe, expect, it } from "vitest";
import type { ChatMessage, SessionCostEstimate } from "../../../../shared/ipc";
import { projectChatCost } from "./costPresentation";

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

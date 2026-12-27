// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { ChatMessage, HarnessSettings, TurnCostEstimate } from "../../../shared/ipc";
import { ChatView } from "./ChatView";
import { modelCostEn, modelCostZh } from "../lib/modelCostI18n";

function turn(messageId: string, overrides: Partial<TurnCostEstimate> = {}): TurnCostEstimate {
  return { messageId, status: "priced", amount: 0.00225, ...overrides };
}

function assistant(id: string, overrides: Partial<ChatMessage> = {}): ChatMessage {
  return {
    id,
    role: "assistant",
    createdAt: 1,
    completion: { finishReason: "stop", aborted: false },
    parts: [{ type: "text", text: `answer ${id}` }],
    ...overrides,
  } as ChatMessage;
}

const originalInnerWidth = window.innerWidth;

beforeAll(() => {
  Element.prototype.scrollTo = () => {};
});

afterEach(() => {
  cleanup();
  Object.defineProperty(window, "innerWidth", { configurable: true, writable: true, value: originalInnerWidth });
});

const settings: HarnessSettings = {
  profiles: [],
  activeProfileId: "",
  activeModel: "",
  workspaceRoot: "",
  permissionMode: "ask",
} as HarnessSettings;

function renderChat(cost: Parameters<typeof import("./ChatView").ChatView>[0]["cost"], messageList = [assistant("a1")], extra: Partial<Parameters<typeof import("./ChatView").ChatView>[0]> = {}) {
  return render(
    <ChatView
      t={(key) => modelCostZh[key as keyof typeof modelCostZh] ?? key}
      messages={messageList}
      streaming={false}
      permission={null}
      question={null}
      settings={settings}
      onPatchSettings={() => {}}
      onSend={() => {}}
      onEditResend={() => {}}
      onStop={() => {}}
      onPermissionRespond={() => {}}
      onQuestionRespond={() => {}}
      activity={{ todos: { done: 0, total: 0 }, runs: { running: 0, finished: 0, failed: 0, finishedThisTurn: false } }}
      runsDetail={{ running: [], finished: [] }}
      turnStartedAt={1}
      onOpenDockTab={() => {}}
      cost={cost}
      {...extra}
    />,
  );
}

describe("ChatView G-03a conversation cost", () => {
  it("会话卡显示合计、已计价覆盖比例和估算口径", () => {
    renderChat({
      turns: [turn("a1"), turn("a2", { status: "unpriced" }), turn("a3", { status: "unavailable", amount: undefined })],
      pricedTurns: 1,
      totalTurns: 3,
      amount: 0.00225,
    });
    const card = screen.getByTestId("chat-cost-summary");
    expect(card).toHaveTextContent(`${modelCostZh["cost.session"]} 0.00225`);
    expect(card).toHaveTextContent(modelCostZh["cost.partial"].replace("{priced}", "1").replace("{total}", "3"));
    expect(card).toHaveTextContent(modelCostZh["cost.sessionHint"]);
    expect(card).toHaveTextContent("1/3 轮");
  });

  it("管理模型入口只调用模型管理，不发送消息或重复会话卡", () => {
    const onManageModels = vi.fn();
    const onSend = vi.fn();
    renderChat({ turns: [turn("a1")], pricedTurns: 1, totalTurns: 1, amount: 0 }, [assistant("a1")], { onManageModels, onSend });
    fireEvent.click(screen.getByRole("button", { name: modelCostZh["cost.manageModels"] }));
    expect(onManageModels).toHaveBeenCalledTimes(1);
    expect(onSend).not.toHaveBeenCalled();
    expect(screen.getAllByTestId("chat-cost-summary")).toHaveLength(1);
  });

  it("新分叉没有新增调用时显示尚无新增调用，不把复制历史算成零费用", () => {
    const view = renderChat({ turns: [], pricedTurns: 0, totalTurns: 0 }, [assistant("inherited-a1")], { isFork: true });
    const card = screen.getByTestId("chat-cost-summary");
    expect(card).toHaveTextContent(modelCostZh["cost.noNewCalls"]);
    expect(card).toHaveTextContent(modelCostZh["cost.forkHint"]);
    expect(card.textContent).not.toMatch(/\d/);
    expect(view.container).not.toHaveTextContent("0.00");
    expect(screen.queryByTestId("chat-cost-status")).toBeNull();
  });

  it("分叉只展示新调用的实际费用和编辑入口，复制的历史不重复计费", () => {
    const current = turn("new", { modelId: "m", providerId: "p", editable: true });
    const onEditCost = vi.fn();
    renderChat(
      { turns: [current], pricedTurns: 1, totalTurns: 1, amount: current.amount },
      [assistant("inherited", { completion: undefined }), assistant("new")],
      { isFork: true, onEditCost },
    );
    expect(screen.queryByTestId("turn-cost-inherited")).toBeNull();
    expect(screen.getByTestId("turn-cost-amount-new")).toHaveTextContent("0.00225");
    expect(screen.getByTestId("chat-cost-coverage")).toHaveTextContent("1/1");
    fireEvent.click(within(screen.getByTestId("turn-cost-new")).getByRole("button"));
    expect(onEditCost).toHaveBeenCalledExactlyOnceWith(current);
  });

  it("普通会话首轮进行中不显示费用卡或紧凑状态", () => {
    const view = renderChat({ turns: [], pricedTurns: 0, totalTurns: 0 }, [assistant("streaming-a1", { streaming: true, completion: undefined })], { streaming: true });
    expect(view.container).not.toHaveTextContent(modelCostZh["cost.noNewCalls"]);
    expect(view.container).not.toHaveTextContent(modelCostZh["cost.forkHint"]);
    expect(screen.queryByTestId("chat-cost-summary")).toBeNull();
    expect(screen.queryByTestId("chat-cost-status")).toBeNull();
  });

  it("普通会话零估算轮次不显示空摘要或分叉说明", () => {
    const view = renderChat({ turns: [], pricedTurns: 0, totalTurns: 0 }, [assistant("a1")]);
    expect(view.container).not.toHaveTextContent(modelCostZh["cost.noNewCalls"]);
    expect(view.container).not.toHaveTextContent(modelCostZh["cost.forkHint"]);
    expect(screen.queryByTestId("chat-cost-summary")).toBeNull();
    expect(screen.queryByTestId("chat-cost-status")).toBeNull();
  });

  it("没有费用 DTO 时不为旧助手消息制造费用行", () => {
    const view = renderChat(undefined, [assistant("legacy-a1", { completion: undefined })]);
    expect(screen.queryByTestId("turn-cost-legacy-a1")).toBeNull();
    expect(view.container).not.toHaveTextContent(modelCostZh["cost.turn"]);
    expect(screen.queryByTestId("chat-cost-summary")).toBeNull();
    expect(screen.queryByTestId("chat-cost-status")).toBeNull();
  });

  it("中间纯工具助手块不显示本轮费用", () => {
    const toolOnly = assistant("tools-a1", {
      completion: undefined,
      parts: [
        { type: "toolCall", id: "read-1", toolName: "Read", args: { file_path: "src/a.ts" } },
        { type: "toolResult", toolCallId: "read-1", content: "ok", isError: false },
      ],
    });
    renderChat({ turns: [], pricedTurns: 0, totalTurns: 0 }, [toolOnly, assistant("final-a1", { completion: undefined })]);
    expect(screen.queryByTestId("turn-cost-tools-a1")).toBeNull();
    expect(screen.getByTestId("turn-cost-final-a1")).toHaveTextContent(modelCostZh["cost.usageUnavailable"]);
    expect(screen.getByTestId("chat-cost-coverage")).toHaveTextContent("已计价 0/1 轮");
  });

  it.each([
    { labels: modelCostZh, coverage: "已计价 0/3 轮" },
    { labels: modelCostEn, coverage: "0/3 turns priced" },
  ])("普通会话只有无完成记录的终答时，卡片显示 $coverage，窄窗可跳回卡片", ({ labels, coverage }) => {
    const messages = ["a1", "a2", "a3"].map((id) => assistant(id, { completion: undefined }));
    const view = renderChat({ turns: [], pricedTurns: 0, totalTurns: 0 }, messages, {
      t: (key) => labels[key as keyof typeof labels] ?? key,
      onManageModels: vi.fn(),
      onEditCost: vi.fn(),
    });
    const unavailable = labels["cost.usageUnavailable"];
    for (const { id } of messages) {
      expect(screen.getByTestId(`turn-cost-${id}`)).toHaveTextContent(`${labels["cost.turn"]} ${unavailable}`);
    }
    const card = screen.getByTestId("chat-cost-summary");
    expect(card).toHaveAccessibleName(labels["cost.session"]);
    expect(card).toHaveTextContent(labels["cost.sessionHint"]);
    expect(screen.getByTestId("chat-cost-total").textContent).toBe(unavailable);
    expect(screen.getByTestId("chat-cost-coverage")).toHaveTextContent(coverage);
    expect(within(card).getByRole("button", { name: labels["cost.manageModels"] })).toBeVisible();
    expect(view.container).not.toHaveTextContent(labels["cost.editRates"]);
    expect(view.container).not.toHaveTextContent(labels["cost.ratesNotSet"]);
    expect(view.container).not.toHaveTextContent(labels["cost.noNewCalls"]);
    expect(view.container).not.toHaveTextContent(labels["cost.forkHint"]);
    const status = screen.getByTestId("chat-cost-status");
    const label = `${labels["cost.session"]} ${unavailable} · 0/3`;
    expect(status).toHaveAccessibleName(label);
    expect(status).toHaveAttribute("title", label);
    expect(screen.getByTestId("chat-cost-status-amount").textContent).toBe(unavailable);
    expect(screen.getByTestId("chat-cost-status-coverage")).toHaveTextContent("0/3");
    fireEvent.click(status);
    expect(card).toHaveFocus();
  });

  it("有零价调用和缺用量旧轮时保留实际零合计", () => {
    renderChat(
      { turns: [turn("free", { amount: 0 })], pricedTurns: 1, totalTurns: 1, amount: 0 },
      [assistant("legacy", { completion: undefined }), assistant("free")],
    );
    expect(screen.getByTestId("chat-cost-total").textContent).toBe("0");
    expect(screen.getByTestId("chat-cost-status")).toHaveAccessibleName("会话估算 0 · 1/2");
  });

  it("普通会话混合新旧终答时，卡片和窄窗都计入缺用量的旧轮，只合计已计价金额", () => {
    const cost = { turns: [turn("paid")], pricedTurns: 1, totalTurns: 1, amount: 0.00225 };
    renderChat(cost, [assistant("legacy", { completion: undefined }), assistant("paid")]);
    expect(screen.getByTestId("turn-cost-legacy")).toHaveTextContent(modelCostZh["cost.usageUnavailable"]);
    expect(screen.getByTestId("chat-cost-coverage")).toHaveTextContent("已计价 1/2 轮");
    expect(screen.getByTestId("chat-cost-total")).toHaveTextContent("0.00225");
    expect(screen.getByTestId("chat-cost-status-coverage")).toHaveTextContent("1/2");
    expect(screen.getByTestId("chat-cost-status")).toHaveAccessibleName("会话估算 0.00225 · 1/2");
    expect(cost.totalTurns).toBe(1);
  });

  it("工具前的说明、进行中的回复或宿主已有的费用行不会增加分母", () => {
    const intermediate = assistant("tools", {
      completion: undefined,
      parts: [
        { type: "text", text: "Checking files" },
        { type: "toolCall", id: "read", toolName: "Read", args: {} },
        { type: "toolResult", toolCallId: "read", content: "ok", isError: false },
      ],
    });
    renderChat({ turns: [turn("paid")], pricedTurns: 1, totalTurns: 1, amount: 0.00225 }, [
      intermediate,
      assistant("paid", { completion: undefined }),
      assistant("pending", { completion: undefined, streaming: true }),
    ]);
    expect(screen.queryByTestId("turn-cost-tools")).toBeNull();
    expect(screen.queryByTestId("turn-cost-pending")).toBeNull();
    expect(screen.getByTestId("turn-cost-paid")).toHaveTextContent("0.00225");
    expect(screen.getByTestId("chat-cost-coverage")).toHaveTextContent("1/1");
    expect(screen.getByTestId("chat-cost-status-coverage")).toHaveTextContent("1/1");
  });

  it("分叉复制的无 completion 历史不新增本轮费用", () => {
    renderChat(
      { turns: [], pricedTurns: 0, totalTurns: 0 },
      [assistant("inherited-a1", { completion: undefined })],
      { isFork: true },
    );
    expect(screen.getByTestId("chat-cost-summary")).toHaveTextContent(modelCostZh["cost.noNewCalls"]);
    expect(screen.queryByTestId("turn-cost-inherited-a1")).toBeNull();
  });

  it("旧轮缺模型或用量时显示对应不确定性，不补造零值", () => {
    const view = renderChat({
      turns: [
        turn("legacy-model", { status: "unavailable", providerId: undefined, modelId: undefined, inputTokens: 500, cachedInputTokens: 0, outputTokens: 100, amount: undefined }),
        turn("legacy-usage", { status: "unavailable", providerId: "p1", modelId: "m1", inputTokens: undefined, cachedInputTokens: undefined, outputTokens: undefined, amount: undefined, editable: true }),
      ],
      pricedTurns: 0,
      totalTurns: 2,
    }, [assistant("legacy-model"), assistant("legacy-usage")]);
    expect(screen.getByTestId("turn-cost-legacy-model")).toBeTruthy();
    expect(screen.getByTestId("turn-cost-legacy-usage")).toBeTruthy();
    expect(screen.getByTestId("turn-cost-legacy-model")).toHaveTextContent(modelCostZh["cost.modelMissing"]);
    expect(screen.getByTestId("turn-cost-legacy-usage")).toHaveTextContent(modelCostZh["cost.usageUnavailable"]);
    expect(screen.queryByText("0", { exact: true })).toBeNull();
    expect(view.container).not.toHaveTextContent("undefined");
  });

  it("缺价旧轮显示未设置单价并保留已计价轮数与全部轮数", () => {
    renderChat({
      turns: [turn("a1"), turn("a2", { status: "unpriced", providerId: "provider-a", modelId: "model-a", amount: undefined })],
      pricedTurns: 1,
      totalTurns: 2,
      amount: 0.00225,
    }, [assistant("a1"), assistant("a2")]);
    expect(screen.getAllByText(modelCostZh["cost.ratesNotSet"]).length).toBeGreaterThan(0);
    expect(screen.getByTestId("chat-cost-summary")).toHaveTextContent("已计价 1/2 轮");
  });

  it("会话卡在 ≤600px 收紧留白，并在紧凑状态中保留费用与覆盖比例", () => {
    Object.defineProperty(window, "innerWidth", { configurable: true, writable: true, value: 600 });
    renderChat({ turns: [turn("a1"), turn("a2", { status: "unpriced", providerId: "provider-a", modelId: "model-a", amount: undefined })], pricedTurns: 1, totalTurns: 2, amount: 0.00225 }, [assistant("a1")]);
    const card = screen.getByTestId("chat-cost-summary");
    expect(card).toHaveClass("[@media(max-width:600px)]:p-(--space-3)");
    const status = screen.getByTestId("chat-cost-status");
    expect(status.parentElement).toBe(screen.getByTestId("composer-status-row"));
    expect(status).toHaveClass("[@media(max-width:600px)]:flex");
    expect(status).toHaveTextContent("0.00225");
    expect(status).toHaveTextContent("1/2");
    expect(screen.getAllByTestId("chat-cost-summary")).toHaveLength(1);
    expect(screen.getAllByTestId("chat-cost-status")).toHaveLength(1);
  });

  it("≥601px 保留完整会话卡且不显示重复的紧凑费用状态", () => {
    Object.defineProperty(window, "innerWidth", { configurable: true, writable: true, value: 601 });
    renderChat({ turns: [turn("a1")], pricedTurns: 1, totalTurns: 1, amount: 0.00225 });
    expect(screen.getByTestId("chat-cost-summary")).toBeTruthy();
    expect(screen.getByTestId("chat-cost-status")).toHaveClass("hidden");
    expect(screen.getAllByTestId("chat-cost-summary")).toHaveLength(1);
  });

  it("已移除配置的轮次显示配置不可用，会话和窄窗不误报缺价", () => {
    renderChat(
      {
        turns: [turn("removed-model", { status: "unavailable", providerId: "removed-provider", modelId: "removed-model", inputTokens: 500, cachedInputTokens: 250, outputTokens: 100, amount: undefined, editable: undefined })],
        pricedTurns: 0,
        totalTurns: 1,
      },
      [assistant("removed-model")],
      { onManageModels: vi.fn() },
    );
    expect(screen.getByTestId("turn-cost-removed-model")).toHaveTextContent(modelCostZh["cost.configMissing"]);
    expect(screen.getByTestId("chat-cost-summary")).toHaveTextContent(modelCostZh["cost.configMissing"]);
    expect(screen.getByTestId("chat-cost-status")).toHaveTextContent(modelCostZh["cost.configMissing"]);
    expect(screen.queryByText(modelCostZh["cost.ratesNotSet"])).toBeNull();
    expect(screen.getAllByRole("button", { name: modelCostZh["cost.manageModels"] })).toHaveLength(1);
    expect(screen.queryByRole("button", { name: modelCostZh["cost.ratesNotSet"] })).toBeNull();
  });

  it("用量缺失的轮次显示用量不可用，会话和窄窗不误报缺价", () => {
    renderChat(
      {
        turns: [turn("no-usage", { status: "unavailable", providerId: "provider-a", modelId: "model-a", inputTokens: undefined, cachedInputTokens: undefined, outputTokens: undefined, amount: undefined, editable: true })],
        pricedTurns: 0,
        totalTurns: 1,
      },
      [assistant("no-usage")],
    );
    expect(screen.getByTestId("turn-cost-no-usage")).toHaveTextContent(modelCostZh["cost.usageUnavailable"]);
    expect(screen.getByTestId("chat-cost-summary")).toHaveTextContent(modelCostZh["cost.usageUnavailable"]);
    expect(screen.getByTestId("chat-cost-status")).toHaveTextContent(modelCostZh["cost.usageUnavailable"]);
    expect(screen.queryByText(modelCostZh["cost.ratesNotSet"])).toBeNull();
  });

  it("缓存用量非法时显示用量不可用，不误报配置或单价缺失", () => {
    renderChat(
      {
        turns: [turn("invalid-cache", { status: "unavailable", providerId: "provider-a", modelId: "model-a", inputTokens: 500, cachedInputTokens: 600, outputTokens: 100, amount: undefined, editable: true })],
        pricedTurns: 0,
        totalTurns: 1,
      },
      [assistant("invalid-cache")],
    );
    expect(screen.getByTestId("turn-cost-invalid-cache")).toHaveTextContent(modelCostZh["cost.usageUnavailable"]);
    expect(screen.getByTestId("chat-cost-summary")).toHaveTextContent(modelCostZh["cost.usageUnavailable"]);
    expect(screen.getByTestId("chat-cost-status")).toHaveTextContent(modelCostZh["cost.usageUnavailable"]);
    expect(screen.queryByText(modelCostZh["cost.ratesNotSet"])).toBeNull();
    expect(screen.queryByText(modelCostZh["cost.configMissing"])).toBeNull();
  });

  it("真正缺价时仍显示未设置单价和唯一管理模型入口", () => {
    renderChat(
      {
        turns: [turn("unpriced", { status: "unpriced", providerId: "provider-a", modelId: "model-a", amount: undefined, editable: true })],
        pricedTurns: 0,
        totalTurns: 1,
      },
      [assistant("unpriced")],
      { onManageModels: vi.fn() },
    );
    expect(screen.getByTestId("turn-cost-unpriced")).toHaveTextContent(modelCostZh["cost.ratesNotSet"]);
    expect(screen.getByTestId("chat-cost-summary")).toHaveTextContent(modelCostZh["cost.ratesNotSet"]);
    expect(screen.getByTestId("chat-cost-status")).toHaveTextContent(modelCostZh["cost.ratesNotSet"]);
    expect(screen.getAllByRole("button", { name: modelCostZh["cost.manageModels"] })).toHaveLength(1);
  });

  it("长模型名与长金额不溢出费用行或会话卡", () => {
    const longModel = `model-${"long-identifier-".repeat(24)}`;
    const view = renderChat({
      turns: [turn("long", { providerId: "provider-a", modelId: longModel, amount: 0.000000000000123456 })],
      pricedTurns: 1,
      totalTurns: 1,
      amount: 0.000000000000123456,
    }, [assistant("long")]);
    const turnRow = screen.getByTestId("turn-cost-long");
    const model = within(turnRow).getByTitle(longModel);
    expect(model.className).toContain("truncate");
    expect(model.className).toContain("min-w-0");
    expect(model.className).toContain("max-w-full");
    expect(turnRow.className).toContain("min-w-0");
    expect(turnRow.querySelectorAll("[data-testid='turn-cost-amount-long']")).toHaveLength(1);
    expect(screen.getByTestId("turn-cost-amount-long")).toHaveTextContent("1.23456e-13");
    expect(screen.getByTestId("chat-cost-total")).toHaveTextContent("1.23456e-13");
    expect(screen.getByTestId("chat-cost-summary").className).toContain("break-words");
    expect(view.container.querySelectorAll("[data-testid='chat-cost-summary']")).toHaveLength(1);
  });

  it("紧凑状态把焦点移回会话卡，刷新后仍只有一个管理模型入口", () => {
    const onManageModels = vi.fn();
    renderChat(
      { turns: [turn("unpriced", { status: "unpriced", providerId: "provider-a", modelId: "model-a", amount: undefined, editable: true })], pricedTurns: 0, totalTurns: 1 },
      [assistant("unpriced")],
      { onManageModels },
    );
    const card = screen.getByTestId("chat-cost-summary");
    const status = screen.getByTestId("chat-cost-status");
    fireEvent.click(status);
    expect(card).toHaveFocus();
    fireEvent.click(screen.getByRole("button", { name: modelCostZh["cost.manageModels"] }));
    expect(onManageModels).toHaveBeenCalledTimes(1);
    expect(screen.getAllByRole("button", { name: modelCostZh["cost.manageModels"] })).toHaveLength(1);
  });

  it("会话估算在空时间线也不占用落地页，不显示费用卡", () => {
    renderChat({ turns: [], pricedTurns: 0, totalTurns: 0 }, []);
    expect(screen.queryByTestId("chat-cost-summary")).toBeNull();
    expect(screen.queryByTestId("chat-cost-status")).toBeNull();
  });

  it("没有会话估算数据时不新增费用卡", () => {
    renderChat(undefined);
    expect(screen.queryByTestId("chat-cost-summary")).toBeNull();
    expect(screen.queryByTestId("chat-cost-status")).toBeNull();
  });
});

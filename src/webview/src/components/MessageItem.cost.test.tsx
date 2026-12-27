// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ChatMessage } from "../../../shared/ipc";
import { MessageItem } from "./MessageItem";
import { modelCostZh } from "../lib/modelCostI18n";

afterEach(cleanup);

const translate = (key: string) => modelCostZh[key as keyof typeof modelCostZh] ?? key;

const message: ChatMessage = {
  id: "a1",
  role: "assistant",
  createdAt: 1,
  completion: { finishReason: "stop", aborted: false },
  parts: [{ type: "text", text: "done" }],
};

const priced = {
  messageId: "a1",
  providerId: "provider-a",
  modelId: "model-a",
  inputTokens: 500,
  cachedInputTokens: 250,
  outputTokens: 100,
  status: "priced" as const,
  amount: 0.00225,
  editable: true,
};

describe("MessageItem G-03a turn cost", () => {
  it("助手回复显示本轮金额、模型和实际用量，缓存不重复计入输入", () => {
    render(
      <MessageItem
        t={translate}
        message={message}
        cost={priced}
      />,
    );
    const row = screen.getByTestId("turn-cost-a1");
    expect(row).toHaveTextContent("本轮估算 0.00225");
    expect(row).toHaveTextContent("model-a");
    expect(row).toHaveTextContent("输入 500，其中缓存读取 250，输出 100");
    expect(row.querySelector(".font-mono")).toBeTruthy();
  });

  it("编辑单价按钮只回传该轮估算，不触发编辑重发或模型切换", () => {
    const onEditCost = vi.fn();
    const onEditSend = vi.fn();
    const onPatchSettings = vi.fn();
    render(
      <div>
        <MessageItem t={translate} message={message} cost={priced} onEditCost={onEditCost} onEditSend={onEditSend} />
        <button type="button" onClick={() => onPatchSettings({})}>unrelated model switch</button>
      </div>,
    );
    fireEvent.click(screen.getByRole("button", { name: "编辑单价" }));
    expect(onEditCost).toHaveBeenCalledTimes(1);
    expect(onEditCost).toHaveBeenCalledWith(priced);
    expect(onEditSend).not.toHaveBeenCalled();
    expect(onPatchSettings).not.toHaveBeenCalled();
  });

  it("没有可编辑配置时不显示编辑单价入口", () => {
    render(<MessageItem t={translate} message={message} cost={{ ...priced, editable: false }} onEditCost={vi.fn()} />);
    expect(screen.queryByRole("button", { name: "编辑单价" })).toBeNull();
    expect(screen.getByTestId("turn-cost-a1")).toHaveTextContent("0.00225");
  });

  it("旧轮缺用量或模型时不显示推测金额或零值", () => {
    const view = render(
      <MessageItem
        t={translate}
        message={message}
        cost={{ ...priced, status: "unavailable", amount: undefined, inputTokens: undefined, cachedInputTokens: undefined, outputTokens: undefined }}
      />,
    );
    expect(screen.getByTestId("turn-cost-a1")).toHaveTextContent("用量不可用");
    expect(view.container).not.toHaveTextContent("0.00");
    expect(view.container).not.toHaveTextContent("输入 undefined");
    view.rerender(
      <MessageItem
        t={translate}
        message={message}
        cost={{ ...priced, status: "unavailable", amount: undefined, providerId: undefined, modelId: undefined }}
      />,
    );
    expect(screen.getByTestId("turn-cost-a1")).toHaveTextContent("未记录模型");
    expect(view.container).not.toHaveTextContent("本轮估算 0");
  });

  it("真实 unavailable DTO 区分未记录模型、配置不可用与用量不可用", () => {
    const usage = { inputTokens: 500, cachedInputTokens: 250, outputTokens: 100 };
    const view = render(
      <MessageItem t={translate} message={message} cost={{ messageId: "a1", ...usage, status: "unavailable" }} />,
    );
    expect(screen.getByTestId("turn-cost-a1")).toHaveTextContent("未记录模型");
    expect(screen.getByTestId("turn-cost-a1")).not.toHaveTextContent("未设置单价");

    view.rerender(
      <MessageItem t={translate} message={message} cost={{ messageId: "a1", providerId: "removed-provider", modelId: "removed-model", ...usage, status: "unavailable" }} />,
    );
    expect(screen.getByTestId("turn-cost-a1")).toHaveTextContent("无法匹配本轮模型配置");
    expect(screen.getByTestId("turn-cost-a1")).toHaveTextContent("输入 500，其中缓存读取 250，输出 100");
    expect(screen.getByTestId("turn-cost-a1")).not.toHaveTextContent("未设置单价");

    view.rerender(
      <MessageItem t={translate} message={message} cost={{ messageId: "a1", providerId: "provider-a", modelId: "model-a", status: "unavailable", editable: true }} onEditCost={vi.fn()} />,
    );
    expect(screen.getByTestId("turn-cost-a1")).toHaveTextContent("用量不可用");
    expect(screen.getByRole("button", { name: "编辑单价" })).toBeTruthy();
    expect(screen.getByTestId("turn-cost-a1")).not.toHaveTextContent("未设置单价");
  });

  it("极小金额按十二位有效数字显示，不四舍五入成零", () => {
    render(<MessageItem t={translate} message={message} cost={{ ...priced, amount: 0.000000000000123456 }} />);
    expect(screen.getByTestId("turn-cost-a1")).toHaveTextContent("本轮估算 1.23456e-13");
    expect(screen.getByTestId("turn-cost-a1")).not.toHaveTextContent("0.0000");
  });

  it("会话估算开启聚合视图时仍保留本轮费用且不重复", () => {
    const withTools: ChatMessage = {
      ...message,
      parts: [
        { type: "text", text: "Progress" },
        { type: "toolCall", id: "edit", toolName: "Edit", args: { file_path: "src/a.ts", old_string: "old", new_string: "new" } },
        { type: "toolResult", toolCallId: "edit", content: "done", isError: false },
        { type: "text", text: "Conclusion" },
      ],
    };
    const summaryT = (key: string) => key === "turn.summary" ? "已编辑 {files} 个文件，运行了 {commands} 条命令" : translate(key);
    const view = render(
      <MessageItem
        t={summaryT}
        message={withTools}
        cost={priced}
        stream={{ showThinking: true, showTodos: true, grouping: { explore: true, terminal: true, changes: false }, aggregateResponse: true }}
      />,
    );
    expect(view.container.querySelectorAll("[data-testid='turn-cost-a1']")).toHaveLength(1);
    expect(screen.getByText("Conclusion")).toBeTruthy();
    expect(screen.getByRole("button", { name: /已编辑/ })).toBeTruthy();
  });

  it("用户气泡与未提供费用数据的助手消息不新增本轮费用行", () => {
    const user: ChatMessage = { id: "u1", role: "user", createdAt: 1, parts: [{ type: "text", text: "hello" }] } as ChatMessage;
    const view = render(<MessageItem t={translate} message={user} cost={{ ...priced, messageId: "u1" }} />);
    expect(screen.queryByTestId("turn-cost-u1")).toBeNull();
    view.rerender(<MessageItem t={translate} message={message} />);
    expect(screen.queryByTestId("turn-cost-a1")).toBeNull();
  });
});

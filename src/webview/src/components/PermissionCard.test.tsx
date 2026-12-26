// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ChatPermissionEvent } from "../../../shared/ipc";
import { zhCN } from "../lib/i18n";
import { PermissionCard } from "./PermissionCard";

afterEach(cleanup);

const t = (key: string): string => zhCN[key] ?? key;

function readRequest(overrides: Partial<ChatPermissionEvent> = {}): ChatPermissionEvent {
  return {
    sessionId: "session-1",
    messageId: "message-1",
    requestId: "request-1",
    toolName: "Read",
    args: { path: "docs/guide.md" },
    resource: { kind: "path", action: "read", scope: "docs/guide.md" },
    ...overrides,
  };
}

function renderCard(extra: Partial<Parameters<typeof PermissionCard>[0]> = {}) {
  const onRespond = vi.fn();
  const view = render(
    <PermissionCard t={t} request={readRequest()} onRespond={onRespond} {...extra} />,
  );
  return { ...view, onRespond: extra.onRespond ?? onRespond };
}

describe("PermissionCard 现有审批行为", () => {
  it("以 alertdialog 展示工具、动作与目标范围", () => {
    renderCard();
    expect(screen.getByRole("alertdialog", { name: "工具调用请求批准" })).toBeTruthy();
    expect(screen.getByText("Read")).toBeTruthy();
    expect(screen.getByText("read · docs/guide.md")).toBeTruthy();
  });

  it("普通请求显示允许、会话内允许与拒绝，保留旧两参数应答", async () => {
    const onRespond = vi.fn().mockResolvedValue({ ok: true });
    renderCard({ onRespond });
    fireEvent.click(screen.getByRole("button", { name: "允许一次" }));
    expect(onRespond).toHaveBeenNthCalledWith(1, "request-1", "allow");
    await screen.findByRole("button", { name: "会话内允许" });
    fireEvent.click(screen.getByRole("button", { name: "会话内允许" }));
    expect(onRespond).toHaveBeenNthCalledWith(2, "request-1", "allowSession");
  });

  it("缺失来源的历史请求显示来源未知，不显示关联 ID", () => {
    renderCard();
    expect(screen.getByText("来源未知")).toBeTruthy();
    expect(screen.queryByText(/childId|routeId|taskId/)).toBeNull();
  });

  it.each([
    ["main", "主会话", undefined, ""],
    ["subagent", "子代理", "child-7", "childId child-7"],
    ["teammate", "具名队友", "route-3", "routeId route-3"],
    ["background", "后台作业", "task-9", "taskId task-9"],
  ] as const)("展示 %s 来源及其关联 ID", (kind, label, id, expectedId) => {
    const origin = { kind, ...(kind === "subagent" ? { childId: id } : {}), ...(kind === "teammate" ? { routeId: id } : {}), ...(kind === "background" ? { taskId: id } : {}) };
    renderCard({ request: readRequest({ origin }) });
    expect(screen.getByText(label)).toBeTruthy();
    if (expectedId) expect(screen.getByText(expectedId)).toBeTruthy();
    else expect(screen.queryByText(/childId|routeId|taskId/)).toBeNull();
  });
});

describe("PermissionCard 计划审批", () => {
  const plan = "第一步：核对配置。\n第二步：整理命令。\n最后一行：运行检查。";

  function planRequest(args: Record<string, unknown>): ChatPermissionEvent {
    return readRequest({
      requestId: "plan-request",
      toolName: "plan_submit",
      args,
      resource: { kind: "plan", action: "submit", scope: "session" },
    });
  }

  it("先显示完整计划，只允许批准本计划或拒绝，且保留末行", () => {
    const onRespond = vi.fn();
    renderCard({ request: planRequest({ plan, summary: "整理启动步骤。" }), onRespond });
    expect(screen.getByRole("alertdialog", { name: "计划审批" })).toBeTruthy();
    expect(screen.getByText("摘要")).toBeTruthy();
    expect(screen.getByText("整理启动步骤。")).toBeTruthy();
    const body = screen.getByLabelText(zhCN["permission.card.plan"]);
    expect(body.tabIndex).toBe(0);
    expect(body.textContent).toContain("最后一行：运行检查。");
    expect(screen.queryByRole("button", { name: "会话内允许" })).toBeNull();
    expect(screen.queryByRole("button", { name: "预览项目规则" })).toBeNull();
    expect(screen.queryByRole("button", { name: "本项目规则" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "批准本计划" }));
    expect(onRespond).toHaveBeenCalledWith("plan-request", "allow");
  });

  it.each([undefined, ""])("摘要缺失或为空时不显示摘要，计划正文仍完整", (summary) => {
    renderCard({ request: planRequest({ plan, ...(summary === undefined ? {} : { summary }) }) });
    expect(screen.queryByText("摘要")).toBeNull();
    expect(screen.getByText(plan, { exact: false, normalizer: (text) => text })).toBeTruthy();
  });

  it.each([undefined, {}, { plan: "" }, { plan: "   " }])("计划正文缺失时只能拒绝，并提示重新提交", async (args) => {
    const onRespond = vi.fn();
    renderCard({ request: planRequest(args ?? {}), onRespond });
    expect(screen.queryByRole("button", { name: "批准本计划" })).toBeNull();
    expect(screen.queryByRole("button", { name: "会话内允许" })).toBeNull();
    expect(screen.queryByRole("button", { name: "预览项目规则" })).toBeNull();
    expect(screen.queryByRole("button", { name: "本项目规则" })).toBeNull();
    expect(screen.getByText(/未收到计划正文/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "拒绝" }));
    await act(async () => { await Promise.resolve(); });
    fireEvent.click(screen.getByRole("button", { name: "拒绝" }));
    expect(onRespond).toHaveBeenCalledWith("plan-request", "deny");
  });

  it("计划正文区域可通过键盘聚焦", () => {
    renderCard({ request: planRequest({ plan }) });
    const body = screen.getByText(plan, { normalizer: (text) => text });
    body.focus();
    expect(document.activeElement).toBe(body);
  });
});

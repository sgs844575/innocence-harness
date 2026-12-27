// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ChatPermissionEvent, PermissionPrecheck } from "../../../shared/ipc";
import { createT, zhCN } from "../lib/i18n";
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

  it("无意见回落把预审结果、目标和最终人工决定分开，保留现有 G04 控件", () => {
    const precheck: PermissionPrecheck = {
      decision: "ask",
      fallback: "undecided",
      reason: "这次写入会修改登录表单的提交逻辑，预审无法确认它是否在你本次要求的改动范围内。",
    };
    renderCard({ request: readRequest({ precheck }) });
    const card = screen.getByTestId("permission-card");
    expect(screen.getByRole("alertdialog").className).not.toContain("44dvh");
    expect(card).toHaveTextContent("智能预审 · 等待你决定");
    expect(card).toHaveTextContent("预审无法判定");
    expect(card).toHaveTextContent(`预审理由 · ${precheck.reason}`);
    expect(card).toHaveTextContent("等待你决定");
    expect(screen.queryByText(/下面的「你的决定」/)).toBeNull();
    expect(screen.getByRole("group", { name: "你的决定" })).toBeTruthy();
    expect(screen.getAllByTestId("permission-precheck-decision")).toHaveLength(1);
    expect(screen.getByTestId("permission-precheck-decision")).toHaveTextContent(/你的决定\s*·\s*等待你决定/);
    expect(screen.getAllByText("你的决定", { exact: true })).toHaveLength(1);
    expect(screen.getByTestId("permission-precheck")).toHaveAttribute("data-precheck-pending", "true");
    expect(screen.getByTestId("permission-precheck").className).toContain("p-(--space-2)");
    expect(screen.getByText("预审理由", { exact: false })).toBeTruthy();
    expect(screen.getByTestId("permission-precheck").compareDocumentPosition(screen.getByTestId("permission-actions")) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(screen.getByTestId("permission-precheck-decision").compareDocumentPosition(screen.getByTestId("permission-actions")) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(screen.getByRole("button", { name: "允许一次" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "会话内允许" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "拒绝" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "预览项目规则" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "本项目规则" })).toBeTruthy();
    const precheckBlock = screen.getByTestId("permission-precheck");
    expect(precheckBlock.closest("button")).toBeNull();
    expect(precheckBlock.querySelector("button")).toBeNull();
  });

  it.each(["timeout", "error"] as const)("%s 回落显示真实转人工原因且保持请求可决定", (fallback) => {
    const precheck: PermissionPrecheck = {
      decision: "ask",
      fallback,
      reason: fallback === "timeout" ? "预审在 20 秒内没有返回结果。" : "当前模型服务没有返回可解析的响应。",
    };
    const onRespond = vi.fn();
    renderCard({ request: readRequest({ precheck }), onRespond });
    expect(screen.getByText(fallback === "timeout" ? "智能预审 · 超时回落" : "智能预审 · 失败回落")).toBeTruthy();
    expect(screen.getByText(fallback === "timeout" ? "预审超时" : "预审不可用")).toBeTruthy();
    expect(screen.getByTestId("permission-precheck")).toHaveTextContent(`转人工原因 · ${precheck.reason}`);
    fireEvent.click(screen.getByRole("button", { name: "允许一次" }));
    expect(onRespond).toHaveBeenCalledWith("request-1", "allow");
    expect(screen.getByRole("alertdialog")).toBeTruthy();
  });

  it("无理由回落不显示猜测文本，英文保留预审标签与人工决定分组", () => {
    const translate = createT("en-US");
    const precheck: PermissionPrecheck = { decision: "ask", fallback: "error" };
    renderCard({ t: translate, request: readRequest({ precheck }) });
    expect(screen.getByText("Smart precheck · Failed")).toBeTruthy();
    expect(screen.getByText("Precheck unavailable")).toBeTruthy();
    expect(screen.getByRole("group", { name: "Your decision" })).toBeTruthy();
    expect(screen.queryByText("Reason for manual review")).toBeNull();
    expect(screen.queryByText(/provider|returned|unparseable|raw|stack|credential|undefined/)).toBeNull();
  });

  it("取消拒绝附注或 Esc 都不响应预审，原请求仍显示人工决定", () => {
    const precheck: PermissionPrecheck = { decision: "ask", fallback: "undecided", reason: "无法确认写入范围。" };
    const onRespond = vi.fn();
    renderCard({ request: readRequest({ precheck }), onRespond });
    fireEvent.click(screen.getByRole("button", { name: "拒绝" }));
    const note = screen.getByRole("textbox", { name: "拒绝理由（可选，将发给助手）" });
    fireEvent.change(note, { target: { value: "先补充证据。" } });
    fireEvent.click(screen.getByRole("button", { name: "取消" }));
    expect(onRespond).not.toHaveBeenCalled();
    expect(screen.getByText("智能预审 · 等待你决定")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "拒绝" }));
    expect(screen.getByRole("textbox", { name: "拒绝理由（可选，将发给助手）" })).toHaveValue("先补充证据。");
    fireEvent.keyDown(screen.getByRole("textbox", { name: "拒绝理由（可选，将发给助手）" }), { key: "Escape" });
    expect(onRespond).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "允许一次" })).toBeTruthy();
    expect(screen.getByText("智能预审 · 等待你决定")).toBeTruthy();
  });

  it("旧 G04 请求没有 precheck 时保持原审批卡，不补写预审状态", () => {
    renderCard();
    expect(screen.queryByTestId("permission-precheck")).toBeNull();
    expect(screen.queryByText(/智能预审|等待你决定/)).toBeNull();
    expect(screen.queryByTestId("permission-precheck-decision")).toBeNull();
    expect(screen.getByRole("alertdialog", { name: "工具调用请求批准" })).toBeTruthy();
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
    expect(screen.queryByTestId("permission-precheck")).toBeNull();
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

  it("没有运行时候审元数据的计划请求保持 G04 原布局，不添加静态预审框", () => {
    const translate = createT("en-US");
    const onRespond = vi.fn();
    renderCard({ t: translate, request: planRequest({ plan }), onRespond });
    expect(screen.queryByTestId("permission-precheck")).toBeNull();
    expect(screen.queryByTestId("permission-precheck-plan")).toBeNull();
    expect(screen.queryByTestId("permission-precheck-decision")).toBeNull();
    expect(screen.queryByText(/Plan mode · Precheck skipped|plan submissions skip precheck|Your decision/i)).toBeNull();
    expect(screen.getByTestId("permission-plan-body")).toHaveTextContent("最后一行：运行检查。");
    expect(screen.getByRole("button", { name: "Approve this plan" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Allow for session" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Preview project rule" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Approve this plan" }));
    expect(onRespond).toHaveBeenCalledWith("plan-request", "allow");
  });
});

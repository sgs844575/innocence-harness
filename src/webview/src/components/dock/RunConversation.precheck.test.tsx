// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import type { PermissionPrecheck } from "../../../../shared/ipc";
import { createT } from "../../lib/i18n";
import type { SubagentRun, SubagentRunTool } from "../../state/subagentRuns";
import { RunConversation } from "./RunConversation";

afterEach(cleanup);

function renderTools(tools: SubagentRunTool[], locale: "zh-CN" | "en-US" = "zh-CN") {
  const run: SubagentRun = {
    childId: "child", parentSessionId: "parent", description: "核对说明", status: "completed",
    startedAt: 1, endedAt: 50, text: "", entries: tools.map((tool) => ({ kind: "tool", tool })),
  };
  const t = createT(locale);
  render(<RunConversation run={run} onBack={() => {}} t={t} grouping={{ explore: true, changes: true, terminal: true }} />);
  return t;
}

describe("子代理工具预审", () => {
  it("工具运行中穿插正文和思考时，结果回填原工具行且保留段落", () => {
    const run: SubagentRun = {
      childId: "child", parentSessionId: "parent", description: "核对说明", status: "completed",
      startedAt: 1, endedAt: 50, text: "", entries: [
        { kind: "tool", tool: { name: "Edit", phase: "call", invocationId: "edit", args: { path: "checked.md" }, at: 1 } },
        { kind: "thinking", text: "检查目录" },
        { kind: "text", text: "正在核对引用" },
        { kind: "tool", tool: { name: "Edit", phase: "result", invocationId: "edit", at: 2,
          precheck: { decision: "allow", reason: "只改动指定文档" } } },
      ],
    };
    render(<RunConversation run={run} onBack={() => {}} t={createT("zh-CN")} />);
    const card = screen.getByTestId("permission-precheck");
    expect(card).toHaveTextContent("只改动指定文档");
    expect(card.compareDocumentPosition(screen.getByText("正在核对引用")) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it.each(["zh-CN", "en-US"] as const)("分组开启时同名工具各自显示预审，折叠明细后仍可读 %s", (locale) => {
    const t = renderTools([
      { name: "Read", phase: "call", invocationId: "a", at: 1, args: { path: "docs/a.md" } },
      { name: "Read", phase: "call", invocationId: "b", at: 2, args: { path: "docs/b.md" } },
      { name: "Read", phase: "result", invocationId: "a", at: 3, result: "allowed",
        precheck: { decision: "allow", reason: "检查说明" } },
      { name: "Read", phase: "result", invocationId: "b", at: 4, result: "denied", isError: true,
        precheck: { decision: "deny", reason: "超出范围", cached: true } },
    ], locale);
    expect(screen.getByTestId("tool-group-approval")).toHaveTextContent(t("tool.group.precheck"));
    expect(screen.queryByTestId("permission-precheck")).toBeNull();
    fireEvent.click(screen.getByTestId("tool-group-toggle"));
    const cards = screen.getAllByTestId("permission-precheck");
    expect(cards).toHaveLength(2);
    expect(cards[0]).toHaveTextContent(t("chat.precheck.allowed"));
    expect(cards[0]).toHaveTextContent("docs/a.md");
    expect(cards[0]).toHaveTextContent("检查说明");
    expect(cards[1]).toHaveTextContent(t("chat.precheck.cachedDenied"));
    expect(cards[1]).toHaveTextContent("docs/b.md");
    expect(cards[1]).toHaveTextContent("超出范围");
    expect(screen.queryByTestId("permission-precheck-human-decision")).toBeNull();
    const preview = screen.getAllByRole("button", { name: t("tool.preview") })[0]!;
    fireEvent.click(preview);
    expect(preview).toHaveAttribute("aria-expanded", "true");
    fireEvent.click(preview);
    expect(preview).toHaveAttribute("aria-expanded", "false");
    expect(cards[0]).toBeVisible();
  });

  it("转人工仅显示真实决定，命令原文不重复出现在预审或决定卡", () => {
    const command = "private command argument";
    const t = renderTools([
      { name: "Bash", phase: "call", invocationId: "a", args: { command }, at: 1 },
      { name: "Bash", phase: "result", invocationId: "a", isError: true, at: 2,
        precheck: { decision: "ask", fallback: "timeout" }, permissionSource: "denied" },
      { name: "Read", phase: "call", invocationId: "b", args: { path: "docs/a.md" }, at: 3 },
      { name: "Read", phase: "result", invocationId: "b", isError: true, at: 4,
        precheck: { decision: "ask", fallback: "undecided", reason: "无法判断" } },
    ]);
    const cards = screen.getAllByTestId("permission-precheck");
    expect(cards[0]).toHaveTextContent(t("chat.precheck.fallbackTimeout"));
    expect(cards[0]).not.toHaveTextContent(command);
    expect(cards[1]).toHaveTextContent(t("chat.precheck.noVerdict"));
    expect(cards[1]).toHaveTextContent("无法判断");
    expect(screen.getByTestId("permission-precheck-human-decision")).toHaveTextContent(t("chat.precheck.yourDecision"));
    const receipt = screen.getByTestId("permission-receipt");
    expect(receipt).toHaveTextContent(t("permission.receipt.denied"));
    expect(receipt).not.toHaveTextContent(command);
    expect(screen.queryByTestId("permission-precheck-decision")).toBeNull();
  });

  it("无参数也能展示有效回落，忽略非法理由、未知决定来源和无键历史", () => {
    renderTools([
      { name: "Read", phase: "call", invocationId: "a", at: 1, title: "legacy" },
      { name: "Read", phase: "result", invocationId: "a", at: 2,
        precheck: { decision: "ask", fallback: "error" }, permissionSource: "invalid" as never },
      { name: "Read", phase: "call", invocationId: "b", at: 3 },
      { name: "Read", phase: "result", invocationId: "b", at: 4,
        precheck: { decision: "allow", reason: 9 } as unknown as PermissionPrecheck, permissionSource: "allowOnce" },
      { name: "Read", phase: "call", at: 5 },
      { name: "Read", phase: "result", at: 6, precheck: { decision: "deny", reason: "无依据" } },
    ]);
    fireEvent.click(screen.getByTestId("tool-group-approval"));
    expect(screen.getByTestId("tool-row-approval")).toHaveFocus();
    expect(screen.getByTestId("permission-precheck")).toHaveAttribute("data-precheck-fallback", "error");
    expect(screen.queryByTestId("permission-receipt")).toBeNull();
    expect(screen.queryByText("无依据")).toBeNull();
  });
});

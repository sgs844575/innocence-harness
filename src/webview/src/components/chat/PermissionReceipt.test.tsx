// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import type { PermissionSource } from "../../../../shared/ipc";
import { PermissionReceipt } from "./PermissionReceipt";
import { buildToolRows } from "./toolRows";

afterEach(cleanup);

const t = (key: string) => key;
const receiptText: Record<PermissionSource, string> = {
  projectAllow: "permission.receipt.projectAllow",
  projectDeny: "permission.receipt.projectDeny",
  sessionGrant: "permission.receipt.sessionGrant",
  savedAllow: "permission.receipt.savedAllow",
  savedDeny: "permission.receipt.savedDeny",
  savedDenyNote: "permission.receipt.savedDenyNote",
  planApproved: "permission.receipt.planApproved",
  allowOnce: "permission.receipt.allowOnce",
  allowedSession: "permission.receipt.allowedSession",
  denied: "permission.receipt.denied",
  deniedNote: "permission.receipt.deniedNote",
};
const denySources = new Set<PermissionSource>(["projectDeny", "savedDeny", "savedDenyNote", "denied", "deniedNote"]);

describe("PermissionReceipt", () => {
  it.each(Object.keys(receiptText) as PermissionSource[])("%s 渲染独立 raised 回执卡与正确色调", (source) => {
    render(<PermissionReceipt t={t} source={source} target="Read · read · docs/guide.md" />);
    const card = screen.getByTestId("permission-receipt");
    expect(card.tagName).toBe("DIV");
    expect(card.className).toContain("bg-(--color-raised)");
    expect(card.className).toContain("border-(--color-border)");
    expect(card.className).toContain("rounded-(--radius-pop)");
    expect(card.className).toContain("shadow-(--shadow-card)");
    expect(screen.getByTestId("permission-receipt-icon")).toHaveClass(
      denySources.has(source) ? "text-(--color-tool-err)" : "text-(--color-tool-ok)",
    );
    expect(screen.getByText(receiptText[source])).toBeTruthy();
    expect(screen.getByText("Read · read · docs/guide.md")).toBeTruthy();
    for (const [candidate, label] of Object.entries(receiptText)) {
      if (candidate !== source) expect(screen.queryByText(label)).toBeNull();
    }
  });

  it("计划批准回执显示真实计划标题与后续写入提示", () => {
    render(<PermissionReceipt t={t} source="planApproved" target="整理启动步骤" />);
    expect(screen.getByText("整理启动步骤")).toBeTruthy();
    expect(screen.getByText("permission.card.planAfterHint")).toBeTruthy();
  });

  it("拒绝附注按 offset 从对应结果原文提取并保留空白，不重复发送", () => {
    const note = "  不要读取。\n请改用说明文档。  ";
    const content = `Permission denied.\n\n${note}`;
    const [row] = buildToolRows([
      { type: "toolCall", id: "read", toolName: "Read", args: { path: ".env" } },
      { type: "toolResult", toolCallId: "read", content, isError: true, permissionSource: "savedDenyNote", permissionNoteStart: content.length - note.length },
    ]);
    render(
      <PermissionReceipt
        t={t}
        source={row!.permissionSource}
        target={row!.permissionTarget}
        note={row!.permissionNote}
      />,
    );
    const quoted = screen.getByTestId("permission-receipt-note");
    expect(quoted.textContent).toBe(note);
    expect(quoted.className).toContain("whitespace-pre-wrap");
    expect(quoted.className).toContain("bg-(--color-surface)");
    expect(screen.getAllByTestId("permission-receipt-note")).toHaveLength(1);
  });

  it.each([undefined, -1, 1.5, 999, Number.NaN])("缺失或越界 offset %s 不显示附注", (permissionNoteStart) => {
    const [row] = buildToolRows([
      { type: "toolCall", id: "read", toolName: "Read", args: { path: ".env" } },
      { type: "toolResult", toolCallId: "read", content: "Permission denied.", isError: true, permissionSource: "deniedNote", permissionNoteStart },
    ]);
    expect(row?.permissionNote).toBeUndefined();
    render(<PermissionReceipt t={t} source={row!.permissionSource} note={row!.permissionNote} />);
    expect(screen.queryByTestId("permission-receipt-note")).toBeNull();
  });

  it("空附注与不适用来源不显示附注", () => {
    const [empty] = buildToolRows([
      { type: "toolCall", id: "read", toolName: "Read", args: { path: ".env" } },
      { type: "toolResult", toolCallId: "read", content: "Permission denied.", isError: true, permissionSource: "deniedNote", permissionNoteStart: 19 },
    ]);
    expect(empty?.permissionNote).toBeUndefined();
    render(<PermissionReceipt t={t} source="deniedNote" note={empty!.permissionNote} />);
    expect(screen.queryByTestId("permission-receipt-note")).toBeNull();
    cleanup();
    render(<PermissionReceipt t={t} source="allowOnce" note="不应显示" />);
    expect(screen.queryByTestId("permission-receipt-note")).toBeNull();
  });

  it("旧结果没有 permissionSource 时不显示回执", () => {
    const parts = [
      { type: "toolCall" as const, id: "c1", toolName: "Read", args: { path: "docs/guide.md" } },
      { type: "toolResult" as const, toolCallId: "c1", content: "ok", isError: false },
    ];
    const [row] = buildToolRows(parts);
    expect(row?.permissionSource).toBeUndefined();
    const { container } = render(<PermissionReceipt t={t} source={row?.permissionSource} />);
    expect(container.textContent).toBe("");
  });

  it("按 toolCallId 配对结果，不串用其他调用的来源或附注", () => {
    const note = "第二个调用的理由";
    const secondContent = `denied\n${note}`;
    const parts = [
      { type: "toolCall" as const, id: "c1", toolName: "Read", args: { path: "docs/a.md" } },
      { type: "toolResult" as const, toolCallId: "c1", content: "denied\n第一个调用的理由", isError: true, permissionSource: "deniedNote" as const, permissionNoteStart: 7 },
      { type: "toolCall" as const, id: "c2", toolName: "Read", args: { path: "docs/b.md" } },
      { type: "toolResult" as const, toolCallId: "c2", content: secondContent, isError: true, permissionSource: "deniedNote" as const, permissionNoteStart: secondContent.length - note.length },
    ];
    const rows = buildToolRows(parts);
    expect(rows.map((row) => row.permissionSource)).toEqual(["deniedNote", "deniedNote"]);
    expect(rows.map((row) => row.permissionNote)).toEqual(["第一个调用的理由", note]);
  });
});

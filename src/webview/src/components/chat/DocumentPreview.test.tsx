// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ContentRef, DocumentPreviewData, InnocenceCodeApi } from "../../../../shared/ipc";
import { createT } from "../../lib/i18n";
import { DocumentPreview } from "./DocumentPreview";
import { ToolRow } from "./ToolRow";

const t = createT("zh-CN");
const previewRef: ContentRef = {
  key: `sha256:${"a".repeat(64)}`,
  mediaType: "application/vnd.innocenceharness.preview+json",
  byteLength: 150,
};
const nextRef = { ...previewRef, key: `sha256:${"b".repeat(64)}` };
const read = vi.fn<InnocenceCodeApi["readDocumentPreview"]>();
const book: DocumentPreviewData = {
  kind: "table", truncated: true,
  sheets: [
    { name: "采购清单", rows: [["名称"], ["阅读灯", "12", "0012"]] },
    { name: "到货记录", rows: [["经手人", "数量"], ["林秋", "10"]] },
  ],
};

beforeEach(() => {
  read.mockReset();
  window.innocencecode = { readDocumentPreview: read } as unknown as InnocenceCodeApi;
});
afterEach(() => {
  cleanup();
  delete (window as { innocencecode?: unknown }).innocencecode;
});

describe("DocumentPreview", () => {
  it("工具行自动展开文档，显示纯文本段落且文件名可打开侧栏", async () => {
    const text = "<img src='external'> **标题**";
    read.mockResolvedValue({ kind: "document", truncated: false, sections: [
      { number: 1, text }, { number: 2, text: "两行\n文字" },
    ] });
    const row = {
      id: "c1", toolName: "Read", verbKey: "tool.verb.read", title: "安排.docx",
      filePath: "资料/安排.docx", running: false, isError: false, resultText: "model summary", previewRef,
    };
    const onOpenFile = vi.fn();
    const { container } = render(<ToolRow row={row} t={t} onOpenFile={onOpenFile} />);
    expect(screen.getByRole("status")).toHaveTextContent(t("sidebar.files.loading"));
    const region = await screen.findByRole("region", { name: row.title });
    expect(region).toHaveAttribute("tabindex", "0");
    expect(region.closest(".max-h-60")).not.toBeNull();
    expect(screen.getByText(text).tagName).toBe("P");
    expect(region.querySelectorAll("p")[1]?.textContent).toBe("两行\n文字");
    expect(container.querySelector("img, pre, code")).toBeNull();
    expect(screen.queryByText(row.resultText)).toBeNull();
    expect(read).toHaveBeenCalledWith(previewRef.key);
    fireEvent.click(screen.getByTitle(row.filePath));
    expect(onOpenFile).toHaveBeenCalledWith(row);
    fireEvent.click(screen.getByTitle(t("tool.preview")));
    expect(screen.queryByRole("region")).toBeNull();
  });

  it.each([["pdf", "第 7 页"], ["slides", "幻灯片 7"]] as const)(
    "%s 保留原始编号和空白页",
    async (kind, label) => {
      read.mockResolvedValue({ kind, truncated: false, sections: [
        { number: 7, text: "活动流程\n下午两点" }, { number: 8, text: "" },
      ] });
      render(<DocumentPreview t={t} previewRef={previewRef} />);
      expect(await screen.findByText(label)).toBeVisible();
      expect(screen.getByText("下午两点")).toBeVisible();
      expect(screen.getByRole("region").querySelectorAll("section")).toHaveLength(2);
    },
  );

  it("工作表含可滚动行列标题，聊天和侧栏独立切换且新文件从第一张开始", async () => {
    read.mockResolvedValue(book);
    const chat = render(<DocumentPreview t={t} previewRef={previewRef} compact />);
    const dock = render(<DocumentPreview t={t} previewRef={previewRef} />);
    const inline = within(chat.container);
    const panel = within(dock.container);
    const table = await inline.findByRole("table", { name: "采购清单" });
    expect(within(table).getByRole("columnheader", { name: "C" })).toHaveClass("sticky");
    expect(within(table).getByRole("rowheader", { name: "2" })).toHaveClass("sticky");
    expect(within(table).getByText("0012")).toHaveTextContent("0012");
    expect(inline.getByRole("status")).toHaveTextContent("内容已截断，仅显示部分内容。");
    expect(inline.getByRole("group", { name: "工作表" })).toBeVisible();
    const second = inline.getByRole("button", { name: "到货记录" });
    fireEvent.click(second);
    expect(second).toHaveAttribute("aria-pressed", "true");
    expect(inline.getByRole("region", { name: "到货记录" })).toHaveTextContent("林秋");
    expect(panel.getByRole("table", { name: "采购清单" })).toBeVisible();
    chat.rerender(<DocumentPreview t={t} previewRef={nextRef} compact />);
    expect(await inline.findByRole("table", { name: "采购清单" })).toBeVisible();
  });

  it("单表不显示切换按钮，聊天中的大表格随滚动加载，列名跨过 Z", async () => {
    const rows = Array.from({ length: 200 }, (_, i) => Array.from({ length: 27 }, (_, j) => `${i}-${j}`));
    read.mockResolvedValue({ kind: "table", sheets: [{ name: "表", rows }], truncated: false });
    render(<DocumentPreview t={t} previewRef={previewRef} compact />);
    const region = await screen.findByRole("region");
    expect(screen.queryByRole("group")).toBeNull();
    expect(screen.getByText("AA")).toBeVisible();
    const visibleRows = () => region.querySelectorAll("tbody tr").length;
    const initial = visibleRows();
    expect(initial).toBeLessThan(rows.length);
    fireEvent.scroll(region);
    expect(visibleRows()).toBeGreaterThan(initial);
  });

  it.each([
    [{ kind: "table", sheets: [], truncated: false }, "文件中没有可预览的内容"],
    [{ kind: "document", sections: [], truncated: false }, "文件中没有可预览的内容"],
    [{ kind: "pdf", sections: [{ number: 1, text: " " }], truncated: false }, "没有可提取的文字，文件可能是扫描件。"],
    [null, "无法读取文件，文件可能已损坏或受密码保护。"],
  ] satisfies [DocumentPreviewData | null, string][])("空内容或丢失的快照显示对应提示", async (data, hint) => {
    read.mockResolvedValue(data);
    render(<DocumentPreview t={t} previewRef={previewRef} />);
    expect(await screen.findByText(hint)).toHaveAttribute("role", "status");
  });

  it("无效键不请求内容，读取失败时不暴露内部错误", async () => {
    const { rerender } = render(<DocumentPreview t={t} previewRef={{ ...previewRef, key: "../invalid" }} />);
    expect(screen.getByRole("status")).toHaveTextContent(t("tool.documentUnavailable"));
    expect(read).not.toHaveBeenCalled();
    read.mockRejectedValue(new Error("private details"));
    rerender(<DocumentPreview t={t} previewRef={previewRef} />);
    expect(await screen.findByText(t("tool.documentUnavailable"))).toBeVisible();
    expect(screen.queryByText("private details")).toBeNull();
  });

  it("切换文件后忽略旧请求的迟到响应", async () => {
    let finish!: (data: DocumentPreviewData) => void;
    read.mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }));
    read.mockResolvedValue({ kind: "document", sections: [{ number: 1, text: "新文件" }], truncated: false });
    const { rerender } = render(<DocumentPreview t={t} previewRef={previewRef} />);
    rerender(<DocumentPreview t={t} previewRef={nextRef} />);
    expect(await screen.findByText("新文件")).toBeVisible();
    await act(async () => { finish(book); });
    expect(screen.queryByRole("table")).toBeNull();
    expect(screen.getByText("新文件")).toBeVisible();
  });
});

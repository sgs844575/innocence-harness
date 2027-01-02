// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { PendingInputView, PendingRecoveryResult } from "../../../../shared/pendingRecoveryIpc";
import type { PendingRecoveryState } from "../../state/usePendingRecovery";
import { createT } from "../../lib/i18n";
import { PendingRecoveryDialog } from "./PendingRecoveryDialog";

const first: PendingInputView = {
  id: "first", version: "original", sessionId: "current", createdAt: new Date(2026, 11, 29, 14, 7).getTime(),
  kind: "queue", workspaceRoot: "D:/sample", text: "message\n\nwith lines", source: "main",
  attachments: [{ name: "guide.md", byteLength: 2458 }],
};
const second: PendingInputView = {
  ...first, id: "second", kind: "steer", text: "follow-up", attachments: [], createdAt: first.createdAt + 60_000,
};
const unknown: PendingInputView = { ...second, id: "unknown", kind: "queue", text: "unknown", reason: "uncertain" };
const entry = (n = 0) => screen.getAllByTestId("pending-recovery-entry")[n]!;
const control = (name: string) => screen.getByTestId("pending-recovery-" + name);
const exists = (name: string) => screen.queryByTestId("pending-recovery-" + name);
const key = (value: string, shiftKey = false) => fireEvent.keyDown(document.activeElement!, { key: value, shiftKey });
function setup(items = [first, second, unknown], lang = "zh-CN") {
  const run = vi.fn<PendingRecoveryState["run"]>();
  const recovery: PendingRecoveryState = { items, run, refresh: vi.fn(), loading: false, unavailable: false, busyId: null };
  const onClose = vi.fn();
  const props = { recovery, t: createT(lang), onClose, returnFocus: vi.fn() };
  const view = render(<PendingRecoveryDialog {...props} />);
  const change = (updates: Partial<PendingRecoveryState>, locale = lang) => {
    Object.assign(recovery, updates);
    view.rerender(<PendingRecoveryDialog {...props} t={createT(locale)} />);
  };
  return { run, recovery, change, onClose };
}
function deferred() {
  let resolve!: (result: PendingRecoveryResult) => void;
  const promise = new Promise<PendingRecoveryResult>((done) => { resolve = done; });
  return { promise, resolve };
}
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe("待处理清单和单次操作", () => {
  it("待发扫描件保留选中的实际页码，能力或输入上限不足时不提供发送", () => {
    setup([{ ...first, text: "", reason: "unsupported", attachments: [{ name: "scan.pdf", byteLength: 2048, pages: [2, 4] }] }]);
    expect(control("detail")).toHaveTextContent("第 2、4 页");
    expect(control("detail")).toHaveTextContent("当前模型不支持页图或输入超出上限");
    expect(exists("send")).toBeNull();
    expect(exists("copy")).toBeNull();
  });

  it("默认展开首条并显示接收顺序、时间、来源、工作区和原附件；方向键只移动焦点", () => {
    const { run } = setup();
    expect(screen.getByRole("dialog")).toHaveAccessibleName(/上次未处理的事项.*3/);
    expect(fireEvent.mouseDown(control("overlay"))).toBe(false);
    fireEvent.mouseUp(control("dialog"));
    expect(entry()).toHaveFocus();
    expect(entry()).toHaveTextContent("排队消息");
    expect(entry()).toHaveTextContent("14:07");
    expect(entry(1)).toHaveTextContent("插话");
    expect(entry(2)).toHaveTextContent("待核实");
    expect(control("detail")).toHaveTextContent("你 · 主会话");
    expect(control("detail")).toHaveTextContent(first.workspaceRoot);
    expect(control("detail")).toHaveTextContent("guide.md");
    expect(control("detail")).toHaveTextContent("2.4 KB");
    expect(control("detail")).toHaveTextContent("2026");
    key("ArrowUp");
    expect(entry(2)).toHaveFocus();
    key("Home");
    expect(entry()).toHaveFocus();
    key("End");
    expect(entry(2)).toHaveFocus();
    key("ArrowDown");
    expect(entry()).toHaveFocus();
    expect(entry()).toHaveAttribute("aria-expanded", "true");
    fireEvent.click(entry(1));
    expect(screen.getAllByRole("region")).toHaveLength(1);
    expect(control("detail")).toHaveTextContent("这条插话尚未并入上轮。发送后会作为一条新消息。");
    fireEvent.click(entry(1));
    expect(exists("detail")).toBeNull();
    expect(run).not.toHaveBeenCalled();
    expect(screen.queryByText(/批准|重核/)).toBeNull();
  });

  it("复制只含正文，复制失败保留可选择的完整文本，迟到结果不会落到其他项", async () => {
    const writeText = vi.fn().mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error("secret"));
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    setup();
    fireEvent.click(control("copy"));
    expect(await screen.findByText("已复制消息文本。")).toBeVisible();
    expect(writeText).toHaveBeenCalledExactlyOnceWith(first.text);
    fireEvent.click(control("copy"));
    expect(await screen.findByText("未能复制，可选中文字手动复制。")).toBeVisible();
    expect(control("detail").textContent).toContain(first.text);
    expect(screen.queryByText("secret")).toBeNull();
    const pending = deferred();
    writeText.mockReturnValueOnce(pending.promise);
    fireEvent.click(control("copy"));
    fireEvent.click(entry(1));
    await act(async () => pending.resolve({ ok: true, action: "sent" }));
    expect(exists("feedback")).toBeNull();
  });

  it.each([
    ["missing", "原附件已找不到"], ["unsupported", "当前模型不支持此附件"], ["active", "当前对话正在运行"],
    ["uncertain", "未收到最终结果"], ["expired", "已过期"], ["workspace", "原工作区已改变"],
    ["route", "原会话路径已失效"], ["unavailable", "暂时无法核实"],
  ] as const)("状态 %s 禁止发送，未知结果不能快捷复制", (reason, text) => {
    setup([{ ...first, reason }]);
    expect(control("detail")).toHaveTextContent(text);
    expect(exists("send")).toBeNull();
    if (reason === "uncertain") expect(exists("copy")).toBeNull();
    else expect(control("copy")).toBeVisible();
    expect(control("discard")).toBeEnabled();
  });

  it.each([["task", "任务会话"], ["background", "隔离后台会话"]] as const)("来源 %s 必须保留原标签且只读", (source, label) => {
    setup([{ ...first, source }]);
    expect(control("detail")).toHaveTextContent(label);
    expect(control("detail")).not.toHaveTextContent("主会话");
    expect(entry()).toHaveTextContent("只读");
    expect(exists("send")).toBeNull();
  });

  it("纯附件条目不提供空复制，丢弃确认只切换内容、默认取消，键盘不离开弹窗", () => {
    const { run } = setup([{ ...first, text: "" }], "en-US");
    const original = control("dialog");
    expect(exists("copy")).toBeNull();
    expect(control("send")).toHaveTextContent("Send once");
    fireEvent.click(control("discard"));
    expect(control("dialog")).toBe(original);
    expect(screen.getByRole("dialog", { name: "Discard this message?" })).toHaveTextContent("guide.md");
    expect(control("cancel")).toHaveFocus();
    expect(fireEvent.pointerDown(control("overlay"))).toBe(false);
    expect(fireEvent.mouseDown(control("overlay"))).toBe(false);
    expect(control("cancel")).toHaveFocus();
    expect(screen.getByText(/Dec 29, 2026/)).toBeVisible();
    control("confirm").focus();
    key("Tab");
    expect(control("close")).toHaveFocus();
    key("Tab", true);
    expect(control("confirm")).toHaveFocus();
    fireEvent.pointerDown(document.body);
    expect(control("cancel")).toBeVisible();
    key("Escape");
    expect(control("discard")).toHaveFocus();
    expect(run).not.toHaveBeenCalled();
  });

  it("仅显式丢弃当前项，提交期间双键锁定、不能重复，处理后聚焦下一条", async () => {
    const { run, change } = setup();
    const pending = deferred();
    run.mockReturnValueOnce(pending.promise);
    fireEvent.click(control("discard"));
    expect(run).not.toHaveBeenCalled();
    const commit = control("confirm");
    fireEvent.click(commit);
    fireEvent.click(commit);
    expect(control("dialog")).toHaveFocus();
    expect(fireEvent.pointerDown(control("overlay"))).toBe(false);
    expect(fireEvent.mouseDown(control("overlay"))).toBe(false);
    expect(control("confirm")).toHaveTextContent("正在处理");
    expect(key("Tab")).toBe(false);
    expect(key("Tab", true)).toBe(false);
    key("Escape");
    expect(control("dialog")).toHaveFocus();
    expect(run).toHaveBeenCalledExactlyOnceWith(first, "discard");
    await act(async () => pending.resolve({ ok: true, action: "discarded" }));
    change({ items: [second, unknown] });
    expect(screen.getByText("已丢弃这条消息。")).toBeVisible();
    expect(entry()).toHaveFocus();
    expect(entry()).toHaveAttribute("aria-expanded", "true");
    expect(control("detail")).toHaveTextContent(second.text);
  });

  it("确认期间版本失效不能用旧回调；仅核查的记录确认移除，失败前不丢内容", async () => {
    const { run, change } = setup();
    fireEvent.click(control("discard"));
    const old = control("confirm");
    change({ items: [unknown] });
    fireEvent.click(old);
    expect(run).not.toHaveBeenCalled();
    expect(entry()).toHaveFocus();
    expect(control("feedback")).toHaveTextContent("其他窗口");
    fireEvent.click(control("discard"));
    expect(control("dialog")).toHaveAccessibleName("移除这条记录？");
    run.mockResolvedValueOnce({ ok: false, reason: "unavailable" });
    fireEvent.click(control("confirm"));
    expect(await screen.findByRole("alert")).toHaveTextContent("无法保存");
    expect(control("detail")).toHaveTextContent(unknown.text);
    expect(exists("send")).toBeNull();
  });

  it("投递被拒后按新清单明确重试，读失败时暂停所有主机提交", async () => {
    const { run, change, recovery } = setup();
    run.mockResolvedValueOnce({ ok: false, reason: "failed" });
    fireEvent.click(control("send"));
    expect(await screen.findByRole("alert")).toHaveTextContent("消息尚未发送");
    expect(control("send")).toHaveFocus();
    change({ unavailable: true });
    expect(control("send")).toBeDisabled();
    expect(control("discard")).toBeDisabled();
    fireEvent.click(control("retry"));
    expect(recovery.refresh).toHaveBeenCalledOnce();
    change({ loading: true, unavailable: false });
    expect(control("send")).toBeDisabled();
    change({ loading: false });
    run.mockResolvedValueOnce({ ok: false, reason: "uncertain" });
    await act(async () => { fireEvent.click(control("send")); });
    change({ items: [{ ...first, reason: "uncertain" }] });
    expect(exists("send")).toBeNull();
    expect(run).toHaveBeenCalledTimes(2);
  });

  it("失败前的暂态锁与过期提示只影响当前版本，切换语言保持当前项", async () => {
    const { run, change } = setup();
    fireEvent.click(entry(1));
    change({}, "en-US");
    expect(entry(1)).toHaveAttribute("aria-expanded", "true");
    const pending = deferred();
    run.mockReturnValueOnce(pending.promise);
    fireEvent.click(control("send"));
    expect(control("send")).toHaveTextContent("Sending");
    expect(entry()).toBeDisabled();
    await act(async () => pending.resolve({ ok: false, reason: "stale" }));
    change({ items: [first, unknown] }, "en-US");
    expect(control("feedback")).toHaveTextContent("Another window");
    expect(entry(1)).toHaveFocus();
    expect(entry(1)).toHaveTextContent("Unverified");
    expect(exists("send")).toBeNull();
  });
});


it("对话结束时保留同版本的丢弃确认，不把运行状态更新误报成其他窗口已处理", () => {
  const { run, change } = setup([{ ...first, reason: "active" }]);
  fireEvent.click(control("discard"));
  expect(control("cancel")).toHaveFocus();
  change({ items: [first] });
  expect(control("cancel")).toHaveFocus();
  expect(exists("feedback")).toBeNull();
  change({ items: [{ ...first, reason: "workspace" }] });
  expect(exists("confirm")).toBeNull();
  expect(control("feedback")).toHaveTextContent("状态已更新");
  expect(control("feedback")).not.toHaveTextContent("其他窗口");
  expect(run).not.toHaveBeenCalled();
});

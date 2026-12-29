// @vitest-environment jsdom
import { useRef } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ApprovalChange, ApprovalCommand, ApprovalResult, PendingApprovalView } from "../../../../shared/pendingApprovalIpc";
import type { PendingInputView, PendingRecoveryList } from "../../../../shared/pendingRecoveryIpc";
import { createT } from "../../lib/i18n";
import { PendingRecovery } from "./PendingRecovery";

const bridge = vi.hoisted(() => ({
  pendingRecoveryList: vi.fn<(id: string) => Promise<PendingRecoveryList>>(),
  pendingRecoveryCommand: vi.fn(),
  pendingApprovalCommand: vi.fn<(command: ApprovalCommand) => Promise<ApprovalResult>>(),
  onPendingRecoveryChanged: vi.fn<(fn: (id: string) => void) => () => void>(),
}));
vi.mock("../../lib/ipc", () => ({ hasBridge: () => true, api: bridge }));

const ref = { sessionId: "original", id: "pending", version: "current" };
const approval: PendingApprovalView = {
  ...ref, kind: "approval", source: "main", tool: "Edit", order: 1, createdAt: 3000,
  workspaceRoot: "D:/sample", path: "src/guide.ts", change: "edit",
};
const message: PendingInputView = {
  ...ref, id: "note", kind: "steer", order: 2, createdAt: 1000, workspaceRoot: "D:/sample",
  source: "main", text: "Still waiting", attachments: [],
};
const changes: ApprovalChange[] = [
  { oldStart: 4, newStart: 4, before: "old\r\n", after: "new\n\n" },
  { oldStart: 13, newStart: 14, before: "last", after: "changed" },
];
const preview = { ok: true, action: "review", ticket: "issued-once", changes } as const;
const command = bridge.pendingApprovalCommand;
const applied = vi.fn();
const get = (key: string) => screen.getByTestId("pending-recovery-" + key);
const find = (key: string) => screen.findByTestId("pending-recovery-" + key);
const query = (key: string) => screen.queryByTestId("pending-recovery-" + key);
const all = (key: string) => screen.getAllByTestId("pending-recovery-" + key);
const answer = (action: "cancel" | "deny" | "approve") => ({ ...ref, action, ticket: preview.ticket });
const escape = () => fireEvent.keyDown(document.activeElement!, { key: "Escape" });

function Fixture({ lang = "zh-CN", session = ref.sessionId }: { lang?: string; session?: string }) {
  const input = useRef<HTMLTextAreaElement>(null);
  return <>
    <PendingRecovery key={session} t={createT(lang)} sessionId={session} streaming={false} settings={null}
      input={input} onRecoveryApplied={applied} />
    <textarea ref={input} defaultValue="keep" />
  </>;
}

async function open(approvals = [approval], items: PendingInputView[] = [], lang = "zh-CN") {
  bridge.pendingRecoveryList.mockResolvedValue({ ok: true, items, approvals });
  const view = render(<Fixture lang={lang} />);
  const trigger = await find("reminder");
  expect(query("dialog")).toBeNull();
  fireEvent.click(trigger);
  await waitFor(() => expect(get("detail").querySelector("button:enabled")).not.toBeNull());
  return view;
}

async function review() {
  command.mockResolvedValueOnce(preview);
  fireEvent.click(get("review"));
  await find("approve");
}

function deferred() {
  let resolve!: (result: ApprovalResult) => void;
  const promise = new Promise<ApprovalResult>((done) => { resolve = done; });
  return { promise, resolve };
}

afterEach(() => { cleanup(); vi.resetAllMocks(); });

describe("上次待审批", () => {
  it("与消息按真实顺序共用清单，仅显示可核查的文件摘要，不显示旧参数与通用发送", async () => {
    const limited: PendingApprovalView = { ...approval, order: 3, id: "restricted", reason: "origin", source: "subagent" };
    const withExtra = { ...approval, args: { command: "private-data" } };
    await open([limited, withExtra], [message]);
    expect(all("entry").map((row) => row.dataset.kind)).toEqual(["approval", "steer", "approval"]);
    expect(all("entry")[0]).toHaveFocus();
    expect(get("detail")).toHaveTextContent("编辑工具 · 主会话");
    expect(get("detail")).toHaveTextContent("修改已有文件");
    expect(get("detail")).toHaveTextContent("src/guide.ts");
    expect(get("detail")).toHaveTextContent("D:/sample");
    expect(get("review")).toHaveTextContent("重新核对");
    expect(get("reject")).toHaveTextContent("拒绝");
    for (const id of ["approve", "send", "copy", "remove"]) expect(query(id)).toBeNull();
    expect(screen.queryByText(/private-data/)).toBeNull();
    expect(command).not.toHaveBeenCalled();
    fireEvent.click(all("entry")[1]!);
    expect(get("send")).toBeEnabled();
    fireEvent.click(all("entry")[2]!);
    expect(get("detail")).toHaveTextContent("子代理");
    expect(get("remove")).toBeEnabled();
    expect(query("review")).toBeNull();
    expect(bridge.pendingRecoveryCommand).not.toHaveBeenCalled();
  });

  it("逐行核对所有区块、旧新行号、空行和行尾；默认取消，外侧点击不批准，Esc 撤回并回焦", async () => {
    await open();
    const dialog = get("dialog");
    await review();
    expect(command).toHaveBeenCalledExactlyOnceWith({ ...ref, action: "review" });
    expect(get("dialog")).toBe(dialog);
    expect(dialog).toHaveAccessibleName("允许这次文件修改？");
    expect(get("cancel")).toHaveFocus();
    expect(all("hunk")).toHaveLength(2);
    expect(all("line").map((row) => [row.dataset.side, row.dataset.line, row.dataset.ending])).toEqual([
      ["old", "4", "CRLF"], ["new", "4", "LF"], ["new", "5", "LF"], ["old", "13", "none"], ["new", "14", "none"],
    ]);
    expect(get("diff")).toHaveTextContent("空行");
    expect(get("diff")).toHaveTextContent("末尾无换行");
    expect(get("diff")).toHaveTextContent("changed");
    expect(dialog).not.toHaveTextContent(/允许本会话|保存规则|issued-once/);
    fireEvent.click(get("overlay"));
    expect(get("cancel")).toHaveFocus();
    command.mockResolvedValueOnce({ ok: true, action: "cancelled" });
    escape();
    await waitFor(() => expect(get("review")).toHaveFocus());
    expect(command).toHaveBeenLastCalledWith(answer("cancel"));
    expect(command).toHaveBeenCalledTimes(2);
    expect(applied).not.toHaveBeenCalled();
    escape();
    await waitFor(() => expect(get("reminder")).toHaveFocus());
  });

  it.each(["reject", "remove"] as const)("清单上的 %s 必须明确二次确认，取消不作决定，不使用投递端口", async (action) => {
    const limited = { ...approval, reason: "uncertain" as const };
    await open([action === "reject" ? approval : limited], [message]);
    fireEvent.click(get(action));
    expect(get("cancel")).toHaveFocus();
    expect(get("dialog")).toHaveAccessibleName(action === "reject" ? "拒绝这次操作？" : "移除这条记录？");
    escape();
    expect(get(action)).toHaveFocus();
    expect(command).not.toHaveBeenCalled();
    fireEvent.click(get(action), { detail: 1 });
    fireEvent.click(get("confirm"), { detail: 2 });
    expect(command).not.toHaveBeenCalled();
    command.mockResolvedValueOnce({ ok: true, action: action === "reject" ? "denied" : "removed" });
    fireEvent.click(get("confirm"), { detail: 1 });
    expect(await find("feedback")).toHaveTextContent(action === "reject" ? "已拒绝" : "已移除");
    expect(command).toHaveBeenCalledExactlyOnceWith({ ...ref, action });
    expect(get("entry")).toHaveFocus();
    expect(get("detail")).toHaveTextContent(message.text);
    expect(bridge.pendingRecoveryCommand).not.toHaveBeenCalled();
    expect(applied).not.toHaveBeenCalled();
  });

  it.each(["approve", "deny"] as const)("票据仅用于 %s 一次，保持按键、连击和草稿保护，只在真实成功时刷新工作区", async (action) => {
    const view = await open();
    await review();
    view.rerender(<Fixture lang="en-US" />);
    expect(get("cancel")).toHaveFocus();
    expect(get("approve")).toHaveTextContent("Allow once");
    expect(get("diff")).toHaveTextContent("No newline");
    const request = deferred();
    command.mockReturnValueOnce(request.promise);
    const control = get(action);
    fireEvent.click(control, { detail: 2 });
    expect(command).toHaveBeenCalledOnce();
    control.focus();
    fireEvent.keyDown(control, { key: "Enter" });
    fireEvent.click(control, { detail: 0 });
    fireEvent.click(control);
    expect(get("dialog")).toHaveFocus();
    expect(get("cancel")).toBeDisabled();
    escape();
    expect(command).toHaveBeenCalledTimes(2);
    expect(command).toHaveBeenLastCalledWith(answer(action));
    expect(applied).not.toHaveBeenCalled();
    await act(async () => request.resolve({ ok: true, action: action === "approve" ? "applied" : "denied" }));
    const input = screen.getByRole("textbox");
    await waitFor(() => expect(input).toHaveFocus());
    expect(get("feedback")).toHaveTextContent(action === "approve" ? "approved file edit" : "Denied");
    expect(fireEvent.keyDown(input, { key: "Enter", repeat: true })).toBe(false);
    expect(input).toHaveValue("keep");
    expect(applied).toHaveBeenCalledTimes(action === "approve" ? 1 : 0);
    expect(bridge.pendingRecoveryCommand).not.toHaveBeenCalled();
  });

  it.each(["uncertain", "denied", "conflict", "expired", "origin", "unsupported", "workspace", "active", "unavailable"] as const)(
    "受限项 %s 只能移除，缺失目标时不能杜撰路径或影响", async (reason) => {
      const item: PendingApprovalView = { ...approval, tool: "other", path: undefined, change: undefined, reason };
      await open([item]);
      expect(get("remove")).toBeEnabled();
      expect(get("detail")).not.toHaveTextContent(/src\/guide|修改已有文件/);
      expect(get("detail").textContent).not.toContain("pendingRecovery.");
      for (const id of ["review", "reject", "send", "copy", "approve"]) expect(query(id)).toBeNull();
      fireEvent.click(get("remove"));
      expect(get("dialog")).not.toHaveTextContent(/目标文件|修改已有文件/);
      expect(command).not.toHaveBeenCalled();
    },
  );

  it("核对失败返回原因，重新核对使用新票据，确认期间冲突不报告成功", async () => {
    await open();
    command.mockResolvedValueOnce({ ok: false, reason: "failed" });
    fireEvent.click(get("review"));
    expect(await screen.findByRole("alert")).toHaveTextContent("未能完成核对");
    await waitFor(() => expect(get("review")).toHaveFocus());
    await review();
    command.mockResolvedValueOnce({ ok: false, reason: "conflict" });
    fireEvent.click(get("approve"));
    await screen.findByText(/文件.*变动|文件.*变化/);
    expect(query("approve")).toBeNull();
    expect(get("dialog")).not.toHaveTextContent(/其他窗口|已按本次批准/);
    expect(applied).not.toHaveBeenCalled();
  });

  it("核对不受支持而自动重查仍返回原条目时，保留明确原因", async () => {
    await open();
    command.mockResolvedValueOnce({ ok: false, reason: "unsupported" });
    await act(async () => { fireEvent.click(get("review")); });
    expect(screen.getByRole("alert")).toHaveTextContent("无法完整核实");
    expect(query("approve")).toBeNull();
  });

  it("写入回执丢失，即使重读清单已空也不能显示正常清理或其他窗口已处理", async () => {
    await open();
    await review();
    bridge.pendingRecoveryList.mockResolvedValue({ ok: true, items: [] });
    command.mockRejectedValueOnce(new Error("private error"));
    fireEvent.click(get("approve"));
    expect(await find("feedback")).toHaveTextContent("无法确认上次是否已执行");
    expect(get("feedback")).not.toHaveTextContent(/其他窗口|private error|已按本次批准/);
    expect(applied).not.toHaveBeenCalled();
    expect(query("approve")).toBeNull();
  });

  it.each(["create", "replace"] as const)("写入请求按 %s 说明实际影响，长文本、空白和字节顺序标记完整可核", async (change) => {
    await open([{ ...approval, tool: "Write", change }]);
    const action = change === "create" ? "新建文件" : "替换文件内容";
    expect(get("detail")).toHaveTextContent(action);
    const long = "x".repeat(9000);
    command.mockResolvedValueOnce({ ...preview, changes: [{
      oldStart: 1, newStart: 1, before: change === "replace" ? "content\n" : "", after: "\ufeff" + long + "\r \n\nlast",
    }] });
    fireEvent.click(get("review"));
    expect(await find("diff")).toHaveTextContent(long);
    expect(get("diff")).toHaveTextContent("BOM");
    expect(get("diff")).toHaveTextContent("CR");
    expect(get("diff")).toHaveTextContent("空行");
    expect(get("dialog")).toHaveTextContent(action);
    expect(get("cancel")).toHaveFocus();
    command.mockResolvedValueOnce({ ok: true, action: "cancelled" });
    fireEvent.click(get("close"));
    await waitFor(() => expect(get("review")).toHaveFocus());
    expect(command).toHaveBeenLastCalledWith(answer("cancel"));
  });

  it("确认中的条目被换版后立即撤销，不把旧票据用于新版本", async () => {
    await open();
    await review();
    const old = get("approve");
    command.mockResolvedValue({ ok: true, action: "cancelled" });
    bridge.pendingRecoveryList.mockResolvedValue({ ok: true, items: [], approvals: [{ ...approval, version: "new" }] });
    await act(async () => { bridge.onPendingRecoveryChanged.mock.calls[0]![0](ref.sessionId); });
    await waitFor(() => expect(query("approve")).toBeNull());
    fireEvent.click(old);
    expect(command.mock.calls.map(([c]) => c.action)).toEqual(["review", "cancel"]);
    expect(get("dialog")).not.toHaveTextContent("其他窗口");
    expect(get("entry")).toHaveFocus();
  });

  it("长目录与差异各自可用键盘滚动核查，提交期间两个区域都退出 Tab 顺序", async () => {
    const height = vi.spyOn(Element.prototype, "scrollHeight", "get").mockImplementation(function (this: Element) {
      return this.classList.contains("pending-confirmation") ? 900 : 0;
    });
    try {
      await open([{ ...approval, workspaceRoot: "D:/" + "directory/".repeat(80) }]);
      await review();
      const details = screen.getByRole("region", { name: "审批详情" });
      expect(details).toHaveAttribute("tabindex", "0");
      expect(get("diff")).toHaveAttribute("tabindex", "0");
      expect(get("cancel")).toHaveFocus();
      const request = deferred();
      command.mockReturnValueOnce(request.promise);
      fireEvent.click(get("approve"));
      expect(details).not.toHaveAttribute("tabindex", "0");
      expect(get("diff")).not.toHaveAttribute("tabindex", "0");
      await act(async () => request.resolve({ ok: true, action: "applied" }));
    } finally { height.mockRestore(); }
  });

  it.each([true, false])("切会话时核对回执已到 %s，旧票据撤销一次且结果不得出现在新会话", async (ready) => {
    const view = await open();
    const pending = deferred();
    command.mockReturnValueOnce(pending.promise).mockResolvedValue({ ok: true, action: "cancelled" });
    fireEvent.click(get("review"));
    if (ready) await act(async () => pending.resolve(preview));
    view.rerender(<Fixture session="other" />);
    if (!ready) await act(async () => pending.resolve(preview));
    await waitFor(() => expect(command).toHaveBeenLastCalledWith(answer("cancel")));
    expect(command).toHaveBeenCalledTimes(2);
    expect(query("dialog")).toBeNull();
    expect(query("reminder")).toBeNull();
    expect(applied).not.toHaveBeenCalled();
  });
});

// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ChatMessage } from "../../../../shared/ipc";
import type {
  TurnReviewCommand, TurnReviewCommandPort, TurnReviewFile, TurnReviewResult, TurnReviewView,
} from "../../../../shared/turnReviewIpc";
import { createT } from "../../lib/i18n";
import { TurnReviewPanel } from "./TurnReviewPanel";

afterEach(cleanup);

const t = createT("zh-CN");
const query = { sessionId: "active", messageId: "answer" };
const messages: ChatMessage[] = [
  { id: "old", role: "assistant", createdAt: 1, parts: [] },
  { id: "question", role: "user", createdAt: 2, parts: [{ type: "text", text: "Update files" }] },
  { id: query.messageId, role: "assistant", createdAt: 3, parts: [] },
];
const modified: TurnReviewFile = {
  path: "src/a.ts", id: "id-1", sources: ["edit"], status: "pending", change: "modified", kind: "text",
  hunks: [{ ref: "h", before: "earlier", after: "later", oldStart: 3, newStart: 3, context: [] }],
};
const created: TurnReviewFile = {
  path: "images/new.bin", id: "id-2", sources: ["write"], status: "pending", change: "created", kind: "binary", hunks: [],
};
const deleted: TurnReviewFile = { ...created, path: "deleted.log", id: "id-3", kind: "empty", change: "deleted" };
const snapshot: TurnReviewView = { state: "recorded", version: "one", files: [modified, created, deleted], issues: [] };
const ticket = "nonce";
const preview = (files: TurnReviewFile[] = [modified]): TurnReviewResult => ({
  state: "approval", ticket, workspaceRoot: "D:/verified",
  files: files.map(({ path, change }) => ({ path, change })),
});
const approval = (approve: boolean): TurnReviewCommand => ({ ...query, action: "answer", ticket, approve });
const props = {
  t, sessionId: query.sessionId, messages, target: { messageId: query.messageId, sequence: 1 },
  load: async (): Promise<TurnReviewView> => snapshot,
  children: <span>project</span>,
};
const checkbox = (path = modified.path) => screen.getByRole("checkbox", { name: "选择整个文件 · " + path });
const button = (name: string) => screen.getByRole("button", { name });
const restore = () => button("还原文件…");
const dialog = () => screen.findByRole("dialog", { name: "允许还原所选内容？" });
const commandPort = () => vi.fn<TurnReviewCommandPort>().mockResolvedValueOnce(preview());
async function requestPreview() {
  await screen.findByText("later");
  fireEvent.click(checkbox());
  fireEvent.click(restore());
}
function deferred() {
  let resolve!: (result: TurnReviewResult) => void;
  const promise = new Promise<TurnReviewResult>((done) => { resolve = done; });
  return { resolve, promise };
}

describe("整文件审查", () => {
  it("没有命令端口或文件标识时，即使快照有版本也不显示可操作入口", async () => {
    const panel = render(<TurnReviewPanel {...props} />);
    await screen.findByText("later");
    expect(screen.getByText("只读")).toBeVisible();
    expect(screen.queryByRole("button", { name: /还原|接受|重新审查/ })).toBeNull();
    const files: TurnReviewFile[] = [{ ...modified, id: undefined, status: "unavailable" }];
    panel.rerender(<TurnReviewPanel {...props} command={commandPort()} load={async () => ({ ...snapshot, files })} />);
    await screen.findByText("later");
    expect(screen.getByText("只读")).toBeVisible();
    expect(screen.queryByRole("button", { name: /还原|接受|重新审查/ })).toBeNull();
  });

  it.each<Partial<TurnReviewView>>([
    { inherited: true }, { version: undefined }, { state: "missing" }, { issues: ["uncertain"] },
    { issues: ["interrupted"] }, { issues: ["limit"] }, { issues: ["storage"] },
  ])("没有操作依据时保持只读 %j", async (change) => {
    render(<TurnReviewPanel {...props} command={commandPort()} load={async () => ({ ...snapshot, ...change })} />);
    await screen.findByText("later");
    expect(screen.getByText("只读")).toBeVisible();
    expect(screen.queryByRole("checkbox")).toBeNull();
    expect(screen.queryByRole("button", { name: /还原|查看当前差异|接受|重新审查/ })).toBeNull();
  });

  it("按文件选择，筛选隐藏选择后停止整组提交，显示所选及逐级清除", async () => {
    const command = commandPort();
    const outer = vi.fn();
    render(<div onKeyDown={outer}><TurnReviewPanel {...props} command={command}
      load={async () => ({ ...snapshot, issues: ["ignored", "unverified", "changed"] })} /></div>);
    await screen.findByText("later");
    expect(screen.queryByText("只读")).toBeNull();
    expect(screen.getAllByRole("checkbox")).toHaveLength(3);
    expect(button("还原所选…")).toBeDisabled();
    expect(button("接受所选")).toBeDisabled();
    expect(screen.queryByRole("button", { name: /重新审查|还原区块/ })).toBeNull();
    fireEvent.click(checkbox());
    fireEvent.click(checkbox(created.path));
    expect(screen.getByText("已选 2 个文件")).toBeVisible();
    const field = screen.getByRole("textbox");
    fireEvent.change(field, { target: { value: "SRC/" } });
    expect(screen.getByText("包含 1 个隐藏项")).toBeVisible();
    expect(restore()).toBeDisabled();
    expect(button("接受所选")).toBeDisabled();
    fireEvent.click(restore());
    expect(command).not.toHaveBeenCalled();
    fireEvent.click(button("显示所选"));
    expect(field).toHaveFocus();
    expect(restore()).toBeEnabled();
    expect(checkbox(created.path)).toHaveAttribute("aria-checked", "true");
    fireEvent.change(field, { target: { value: "src" } });
    fireEvent.keyDown(field, { key: "Escape" });
    expect(field).toHaveValue("");
    expect(checkbox()).toHaveAttribute("aria-checked", "true");
    fireEvent.keyDown(field, { key: "Escape" });
    expect(checkbox()).toHaveAttribute("aria-checked", "false");
    expect(outer).not.toHaveBeenCalled();
    fireEvent.keyDown(field, { key: "Escape" });
    expect(outer).toHaveBeenCalledOnce();
  });

  it.each(["清空选择", "还原文件…", "接受所选"])("在操作栏的%s上按 Esc 清除选择后仍可继续退出", async (label) => {
    const outer = vi.fn();
    render(<div onKeyDown={outer}><TurnReviewPanel {...props} command={commandPort()} /></div>);
    await screen.findByText("later");
    fireEvent.click(checkbox());
    button(label).focus();
    fireEvent.keyDown(button(label), { key: "Escape" });
    expect(screen.getByRole("textbox")).toHaveFocus();
    expect(outer).not.toHaveBeenCalled();
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    expect(outer).toHaveBeenCalledOnce();
  });

  it("预览仅发版本和标识，审批展示真实目录与增删改动作，初始焦点在取消，单击外部不批准", async () => {
    const command = vi.fn<TurnReviewCommandPort>()
      .mockResolvedValueOnce(preview(snapshot.files)).mockResolvedValueOnce({ state: "cancelled" });
    render(<TurnReviewPanel {...props} command={command} />);
    await screen.findByText("later");
    for (const file of snapshot.files) fireEvent.click(checkbox(file.path));
    fireEvent.click(button(created.path));
    expect(screen.getByText(/仅可按文件处理/)).toBeVisible();
    fireEvent.click(restore());
    const approvalDialog = await dialog();
    const box = within(approvalDialog);
    expect(command).toHaveBeenCalledExactlyOnceWith({ ...query, action: "prepare", version: "one", fileIds: ["id-1", "id-2", "id-3"] });
    expect(box.getByText("D:/verified")).toBeVisible();
    expect(box.getByText(/第 2 轮 · Update files/)).toBeVisible();
    for (const file of snapshot.files) expect(box.getByText(file.path)).toBeVisible();
    for (const label of ["还原整个文件", "移除本轮新建的文件", "恢复本轮删除的文件"]) expect(box.getByText(label)).toBeVisible();
    expect(box.getByRole("button", { name: "取消" })).toHaveFocus();
    expect(box.queryByRole("checkbox")).toBeNull();
    fireEvent.pointerDown(document.body);
    expect(approvalDialog).toBeVisible();
    expect(command).toHaveBeenCalledOnce();
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(command).toHaveBeenLastCalledWith(approval(false));
    expect(screen.getByText("已取消，文件未变化。")).toBeVisible();
    expect(checkbox()).toHaveAttribute("aria-checked", "true");
    await waitFor(() => expect(restore()).toHaveFocus());
  });

  it("准备和确认分别防重，宿主确认成功后刷新工作区并重读历史，已还原仅供查看", async () => {
    const prepare = deferred();
    const reply = deferred();
    const command = vi.fn<TurnReviewCommandPort>().mockReturnValueOnce(prepare.promise).mockReturnValueOnce(reply.promise);
    const onApplied = vi.fn();
    const load = vi.fn(props.load).mockResolvedValueOnce(snapshot).mockResolvedValueOnce({
      ...snapshot, version: "two", files: [{ ...modified, status: "restored", id: undefined }, created],
    });
    render(<TurnReviewPanel {...props} load={load} command={command} onApplied={onApplied} />);
    await requestPreview();
    fireEvent.click(restore());
    expect(command).toHaveBeenCalledOnce();
    await act(async () => prepare.resolve(preview()));
    await dialog();
    const approve = button("允许本次还原");
    fireEvent.click(approve);
    fireEvent.click(approve);
    fireEvent.keyDown(document, { key: "Escape" });
    expect(command).toHaveBeenCalledTimes(2);
    expect(command).toHaveBeenLastCalledWith(approval(true));
    expect(onApplied).not.toHaveBeenCalled();
    await act(async () => reply.resolve({ state: "applied" }));
    expect(onApplied).toHaveBeenCalledOnce();
    await waitFor(() => expect(load).toHaveBeenCalledTimes(2));
    expect(await screen.findByText("已还原")).toBeVisible();
    expect(screen.getByText("later")).toBeVisible();
    expect(screen.getByText(/已更新工作区/)).toBeVisible();
    expect(screen.getAllByRole("checkbox")).toHaveLength(1);
    expect(button("还原所选…")).toBeDisabled();
    expect(button("接受所选")).toBeDisabled();
  });

  it("冲突明确阻止所选组，按需对照轮末与当前，仅传目标标识，不展示写入口", async () => {
    const files: TurnReviewFile[] = [
      { ...modified, status: "conflict", comparable: true }, created,
      { ...deleted, id: undefined, status: "unavailable" },
    ];
    const command = vi.fn<TurnReviewCommandPort>().mockResolvedValue({
      state: "comparison", path: modified.path, kind: "text",
      hunks: [{ ...modified.hunks[0]!, before: "at-end", after: "manual" }],
    });
    render(<TurnReviewPanel {...props} command={command} load={async () => ({ ...snapshot, files })} />);
    await screen.findByText("later");
    fireEvent.click(checkbox());
    fireEvent.click(checkbox(created.path));
    expect(restore()).toBeDisabled();
    expect(screen.getByText("存在冲突，无法还原")).toBeVisible();
    fireEvent.click(button("查看当前差异"));
    const comparison = within(await screen.findByRole("dialog", { name: "轮末 → 当前文件" }));
    expect(command).toHaveBeenCalledExactlyOnceWith({ ...query, action: "compare", version: "one", fileId: "id-1" });
    expect(comparison.getByText("manual")).toBeVisible();
    expect(comparison.getByText("at-end")).toBeVisible();
    expect(comparison.queryByRole("button", { name: /还原|允许/ })).toBeNull();
    fireEvent.click(comparison.getByRole("button", { name: "知道了" }));
    await waitFor(() => expect(button("查看当前差异")).toHaveFocus());
    expect(checkbox()).toHaveAttribute("aria-checked", "true");
    fireEvent.click(checkbox());
    expect(restore()).toBeEnabled();
    expect(screen.queryByRole("checkbox", { name: /deleted.log/ })).toBeNull();
    expect(command).toHaveBeenCalledOnce();
  });
});

describe("一次性审批的生命周期", () => {
  it.each([true, false])("等待审批回执时焦点留在弹窗，双向 Tab 与 Esc 都不离开（批准 %s）", async (approve) => {
    const reply = deferred();
    const command = commandPort().mockReturnValueOnce(reply.promise);
    render(<TurnReviewPanel {...props} command={command} />);
    await requestPreview();
    const box = await dialog();
    const action = button(approve ? "允许本次还原" : "取消");
    action.focus();
    fireEvent.click(action);
    expect(action).toBeDisabled();
    expect(box).toHaveFocus();
    for (const shiftKey of [false, true]) {
      expect(fireEvent.keyDown(document.activeElement!, { key: "Tab", shiftKey })).toBe(false);
      expect(box).toHaveFocus();
    }
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    expect(box).toHaveFocus();
    expect(command).toHaveBeenCalledTimes(2);
    expect(command).toHaveBeenLastCalledWith(approval(approve));
    await act(async () => reply.resolve({ state: approve ? "applied" : "cancelled" }));
    await waitFor(() => expect(approve ? screen.getByRole("button", { name: /选择轮次/ }) : restore()).toHaveFocus());
  });

  it.each(["turn", "session", "project", "resend", "disabled", "unmount"])("%s 使未消费票据立即失效", async (change) => {
    const command = commandPort().mockResolvedValueOnce({ state: "cancelled" });
    const panel = render(<TurnReviewPanel {...props} command={command} />);
    await requestPreview();
    await dialog();
    if (change === "unmount") panel.unmount();
    else {
      const next = {
        ...props,
        sessionId: change === "session" ? "another" : query.sessionId,
        target: change === "turn" ? { messageId: "old", sequence: 2 } : props.target,
        workspaceRoot: change === "project" ? "D:/other" : undefined,
        historyRevision: change === "resend" ? 1 : undefined,
        command: change === "disabled" ? undefined : command,
      };
      panel.rerender(<TurnReviewPanel {...next} />);
      await screen.findByText("later");
      await waitFor(() => expect(screen.getByRole("button", { name: /选择轮次/ })).toHaveFocus());
    }
    expect(command).toHaveBeenCalledTimes(2);
    expect(command).toHaveBeenLastCalledWith(approval(false));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.queryByText(/已更新工作区/)).toBeNull();
  });

  it("审批准备尚未返回时切换到工作区，迟到的票据立即拒绝且不弹窗", async () => {
    const prepare = deferred();
    const command = vi.fn<TurnReviewCommandPort>().mockReturnValueOnce(prepare.promise)
      .mockResolvedValueOnce({ state: "cancelled" });
    render(<TurnReviewPanel {...props} command={command} />);
    await requestPreview();
    fireEvent.click(screen.getByRole("tab", { name: "工作区" }));
    await act(async () => prepare.resolve(preview()));
    expect(command).toHaveBeenLastCalledWith(approval(false));
    expect(screen.getByText("project")).toBeVisible();
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("从文件审查进入审批后，历史刷新不再用旧文件路径抢走轮次焦点", async () => {
    const command = commandPort().mockResolvedValueOnce({ state: "cancelled" });
    const target = { ...props.target, path: modified.path };
    const panel = render(<TurnReviewPanel {...props} target={target} command={command} />);
    await screen.findByText("later");
    expect(button(modified.path)).toHaveFocus();
    await requestPreview();
    await dialog();
    panel.rerender(<TurnReviewPanel {...props} target={target} command={command} historyRevision={1} />);
    await screen.findByText("later");
    await waitFor(() => expect(screen.getByRole("button", { name: /选择轮次/ })).toHaveFocus());
    expect(command).toHaveBeenLastCalledWith(approval(false));
  });

  it("已明确批准后卸载不会重复消费票据，迟到的写入结果不覆盖新轮次", async () => {
    const late = deferred();
    const command = commandPort().mockReturnValueOnce(late.promise);
    const onApplied = vi.fn();
    const panel = render(<TurnReviewPanel {...props} onApplied={onApplied} command={command} />);
    await requestPreview();
    await dialog();
    fireEvent.click(button("允许本次还原"));
    panel.rerender(<TurnReviewPanel {...props} onApplied={onApplied} command={command}
      target={{ messageId: "old", sequence: 2 }} />);
    await screen.findByText("later");
    await act(async () => late.resolve({ state: "applied" }));
    expect(command).toHaveBeenCalledTimes(2);
    expect(command).toHaveBeenLastCalledWith(approval(true));
    expect(screen.queryByText(t("turnReview.result.applied"))).toBeNull();
    expect(onApplied).not.toHaveBeenCalled();
  });

  it("切换语言不重发审批，键盘焦点循环，取消只应答一次", async () => {
    const command = commandPort().mockResolvedValueOnce({ state: "cancelled" });
    const panel = render(<TurnReviewPanel {...props} command={command} />);
    await requestPreview();
    await dialog();
    panel.rerender(<TurnReviewPanel {...props} t={createT("en-US")} command={(input) => command(input)} />);
    expect(button("Cancel")).toHaveFocus();
    expect(command).toHaveBeenCalledOnce();
    button("Allow this restore").focus();
    fireEvent.keyDown(button("Allow this restore"), { key: "Tab" });
    expect(button("Close")).toHaveFocus();
    fireEvent.keyDown(button("Close"), { key: "Tab", shiftKey: true });
    expect(button("Allow this restore")).toHaveFocus();
    fireEvent.click(button("Cancel"));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(screen.getByText("Canceled. Files unchanged.")).toBeVisible();
    panel.unmount();
    expect(command).toHaveBeenCalledTimes(2);
    expect(command).toHaveBeenLastCalledWith(approval(false));
  });

  it("预览返回的文件和选择不符时不允许批准，拒绝票据并重新核对", async () => {
    const command = vi.fn<TurnReviewCommandPort>().mockResolvedValueOnce(preview([created]))
      .mockResolvedValueOnce({ state: "cancelled" });
    const load = vi.fn(props.load);
    render(<TurnReviewPanel {...props} load={load} command={command} />);
    await requestPreview();
    expect(await screen.findByRole("alert")).toHaveTextContent(t("turnReview.result.stale"));
    expect(command).toHaveBeenLastCalledWith(approval(false));
    expect(screen.queryByRole("dialog")).toBeNull();
    await waitFor(() => expect(load).toHaveBeenCalledTimes(2));
  });

  it.each(["denied", "stale", "conflict", "unavailable", "failed", "uncertain"] as const)(
    "审批失败 %s 指明结果，重读最新状态并清除失效选择，不回报成功",
    async (reason) => {
      const command = commandPort().mockResolvedValueOnce({ state: "error", reason });
      const onApplied = vi.fn();
      const load = vi.fn(props.load).mockResolvedValueOnce(snapshot).mockResolvedValueOnce({
        ...snapshot, version: undefined, issues: reason === "uncertain" ? ["uncertain"] : [],
      });
      render(<TurnReviewPanel {...props} load={load} command={command} onApplied={onApplied} />);
      await requestPreview();
      await dialog();
      fireEvent.click(button("允许本次还原"));
      expect(await screen.findByRole("alert")).toHaveTextContent(t("turnReview.result." + reason));
      expect(await screen.findByText("later")).toBeVisible();
      await waitFor(() => expect(load).toHaveBeenCalledTimes(2));
      expect(onApplied).not.toHaveBeenCalled();
      expect(screen.queryByRole("checkbox")).toBeNull();
      if (reason === "uncertain") {
        expect(screen.getByText(t("turnReview.issue.uncertain"))).toBeVisible();
        expect(screen.queryByText(/均已回滚/)).toBeNull();
      }
    },
  );

  it("批准后应答通道中断时不假定已回滚，预览中断则不放行，不泄露底层异常", async () => {
    const command = vi.fn<TurnReviewCommandPort>().mockRejectedValueOnce(new Error("private-error"))
      .mockResolvedValueOnce(preview()).mockRejectedValueOnce(new Error("private-data"));
    const onApplied = vi.fn();
    const load = vi.fn(props.load);
    render(<TurnReviewPanel {...props} load={load} command={command} onApplied={onApplied} />);
    await requestPreview();
    expect(await screen.findByRole("alert")).toHaveTextContent(t("turnReview.result.unavailable"));
    expect(screen.queryByRole("dialog")).toBeNull();
    await waitFor(() => expect(load).toHaveBeenCalledTimes(2));
    expect(document.body).not.toHaveTextContent("private-error");
    await requestPreview();
    await dialog();
    fireEvent.click(button("允许本次还原"));
    expect(await screen.findByRole("alert")).toHaveTextContent(t("turnReview.result.uncertain"));
    expect(document.body).not.toHaveTextContent("private-data");
    expect(onApplied).not.toHaveBeenCalled();
    await waitFor(() => expect(load).toHaveBeenCalledTimes(3));
  });
});

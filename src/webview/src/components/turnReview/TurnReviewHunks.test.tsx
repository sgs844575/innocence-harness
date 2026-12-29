// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  TurnReviewCommandPort, TurnReviewFile, TurnReviewHunk, TurnReviewResult, TurnReviewView,
} from "../../../../shared/turnReviewIpc";
import { createT } from "../../lib/i18n";
import { TurnReviewPanel, type TurnReviewPanelProps } from "./TurnReviewPanel";

afterEach(cleanup);

const query = { sessionId: "session", messageId: "answer", version: "first" };
const first: TurnReviewHunk = {
  ref: "history-only", id: "h/1", oldStart: 4, newStart: 4, before: "old\n", after: "edited\nnew\n", context: [],
};
const second: TurnReviewHunk = {
  ...first, ref: "second-history", id: "h/2", oldStart: 28, newStart: 29, before: "was", after: "now",
};
const file: TurnReviewFile = {
  path: "src/search.ts", id: "file", sources: ["edit"], status: "pending",
  change: "modified", kind: "text", hunks: [first, second],
};
const image: TurnReviewFile = {
  path: "assets/image.bin", id: "image", sources: ["write"], status: "pending", change: "created", kind: "binary", hunks: [],
};
const snapshot = (...files: TurnReviewFile[]): TurnReviewView => ({ state: "recorded", version: query.version, files, issues: [] });
const accepted = (hunk: TurnReviewHunk): TurnReviewHunk => ({ ...hunk, status: "accepted" });
const restored = (hunk: TurnReviewHunk): TurnReviewHunk => ({ ...hunk, status: "restored", id: undefined });
const partial = { ...file, hunks: [restored(first), second] };
const checkbox = (name: string) => screen.getByRole("checkbox", { name });
const whole = (path = file.path) => checkbox("选择整个文件 · " + path);
const part = (index: number) => checkbox("选择区块 " + index + " · " + file.path);
const button = (name: string) => screen.getByRole("button", { name });
const chooser = () => screen.getByRole("button", { name: /选择轮次/ });
const answer = (approve: boolean) => ({ sessionId: "session", messageId: "answer", action: "answer", approve, ticket: "once" });
const parts = (...hunkIds: string[]) => [{ fileId: "file", hunkIds }];
const partApproval = {
  path: file.path, change: file.change, hunks: [{ index: 2, line: 29 }],
};
const approval = {
  state: "approval" as const, workspaceRoot: "D:/sample", ticket: "once", files: [partApproval],
};
function setup(view = snapshot(file, image), next = view) {
  const command = vi.fn<TurnReviewCommandPort>();
  const onApplied = vi.fn();
  const load = vi.fn(async () => next).mockResolvedValueOnce(view);
  const props: TurnReviewPanelProps = {
    t: createT("zh-CN"), sessionId: query.sessionId, target: { messageId: query.messageId, sequence: 1 },
    messages: [{ id: "answer", role: "assistant", createdAt: 1, parts: [] }],
    load, command, onApplied, children: null,
  };
  return { command, onApplied, load, props, panel: render(<TurnReviewPanel {...props} />) };
}

describe("区块选择与审批", () => {
  it("区块与整选互斥，整选覆盖区块，筛选按隐藏区块数同时阻止两种提交", async () => {
    const { command } = setup();
    await screen.findByText("选择文件或区块");
    fireEvent.click(part(2));
    expect(whole()).toHaveAttribute("aria-checked", "mixed");
    expect(screen.getByText("已选 1 个区块")).toBeVisible();
    fireEvent.click(whole());
    expect(screen.getAllByText("整文件已选")).toHaveLength(2);
    expect(screen.queryByRole("checkbox", { name: /区块/ })).toBeNull();
    expect(button("还原文件…")).toBeEnabled();
    fireEvent.click(whole());
    expect(part(2)).toHaveAttribute("aria-checked", "false");
    fireEvent.click(part(2));
    fireEvent.click(part(1));
    fireEvent.click(whole(image.path));
    expect(screen.getByText("已选 3 项")).toBeVisible();
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "assets" } });
    expect(screen.getByText("包含 2 个隐藏项")).toBeVisible();
    for (const label of ["还原所选…", "接受所选"]) {
      expect(button(label)).toBeDisabled();
      fireEvent.click(button(label));
    }
    expect(command).not.toHaveBeenCalled();
    fireEvent.click(button("显示所选"));
    expect(screen.getByRole("textbox")).toHaveFocus();
    expect(part(2)).toHaveAttribute("aria-checked", "true");
    expect(button("接受所选")).toBeEnabled();
    expect(button("还原所选…")).toBeEnabled();
  });

  it("混选按原位置发送区块标识，审批按真实动作和新行号展示，取消保留选择", async () => {
    const { command } = setup();
    command.mockResolvedValueOnce({
      ...approval,
      files: [{ path: image.path, change: image.change }, { ...partApproval, hunks: [{ index: 1, line: 4 }, ...partApproval.hunks] }],
    }).mockResolvedValueOnce({ state: "cancelled" });
    await screen.findByText("now");
    fireEvent.click(part(2));
    fireEvent.click(part(1));
    fireEvent.click(whole(image.path));
    fireEvent.click(button("还原所选…"));
    const box = within(await screen.findByRole("dialog"));
    expect(command).toHaveBeenCalledExactlyOnceWith({
      ...query, action: "prepare", fileIds: ["image"], parts: parts("h/1", "h/2"),
    });
    expect(box.getByText("移除本轮新建的文件")).toBeVisible();
    expect(box.getByText("仅还原所选区块 · 区块 1 · 第 4 行")).toBeVisible();
    expect(box.getByText("仅还原所选区块 · 区块 2 · 第 29 行")).toBeVisible();
    expect(box.getByText(/整文件还原会撤销/)).toBeVisible();
    expect(box.getByText(/只还原所选区块/)).toBeVisible();
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    await waitFor(() => expect(button("还原所选…")).toHaveFocus());
    expect(command).toHaveBeenLastCalledWith(answer(false));
    expect(screen.getByText("已选 3 项")).toBeVisible();
  });

  it.each([
    { hunks: undefined }, { hunks: [] }, { hunks: [{ index: 1, line: 4 }] }, { hunks: [{ index: 2, line: 28 }] },
    { hunks: [{ index: 2, line: 29 }, { index: 2, line: 29 }] },
  ])(
    "区块预览退化为整文件、重复或位置不符时拒绝票据并刷新 %j", async ({ hunks }) => {
      const { command, load } = setup();
      command.mockResolvedValueOnce({ ...approval, files: [{ ...partApproval, hunks }] })
        .mockResolvedValueOnce({ state: "cancelled" });
      await screen.findByText("now");
      fireEvent.click(part(2));
      fireEvent.click(button("还原区块…"));
      expect(await screen.findByRole("alert")).toHaveTextContent("记录或审批已失效");
      expect(command).toHaveBeenLastCalledWith(answer(false));
      expect(screen.queryByRole("dialog")).toBeNull();
      // 提示在渲染时出现，新请求由随后的副作用发出。
      await waitFor(() => expect(load).toHaveBeenCalledTimes(2));
    },
  );

  it("仅还原区块，保留原始差异与剩余区块，不能用整文件覆盖已有决定", async () => {
    const { command, onApplied } = setup(snapshot(file), snapshot({ ...file, hunks: [first, restored(second)] }));
    command.mockResolvedValueOnce(approval).mockResolvedValueOnce({ state: "applied" });
    await screen.findByText("now");
    fireEvent.click(part(2));
    fireEvent.click(button("还原区块…"));
    const box = within(await screen.findByRole("dialog"));
    expect(box.queryByText(/整文件还原会撤销/)).toBeNull();
    expect(box.getByText(/只还原所选区块/)).toBeVisible();
    expect(command).toHaveBeenCalledExactlyOnceWith({ ...query, action: "prepare", fileIds: [], parts: parts("h/2") });
    fireEvent.click(button("允许本次还原"));
    expect(await screen.findByText("部分已还原")).toBeVisible();
    expect(command).toHaveBeenLastCalledWith(answer(true));
    expect(onApplied).toHaveBeenCalledOnce();
    expect(checkbox("文件已有区块处理记录，请按区块继续。")).toBeDisabled();
    expect(screen.getByText("已还原")).toBeVisible();
    expect(screen.getByText("now")).toBeVisible();
    expect(screen.getByText("was")).toBeVisible();
    expect(screen.queryByRole("button", { name: /重新审查/ })).toBeNull();
    fireEvent.click(part(1));
    expect(button("还原区块…")).toBeEnabled();
  });
});

describe("接受与重新审查", () => {
  it("部分还原后以预期内容对照当前文件，冲突阻止还原但可接受混合选择", async () => {
    const conflict: TurnReviewFile = { ...partial, status: "conflict", comparable: true };
    const { command, onApplied, load } = setup(snapshot(conflict, image), snapshot(
      { ...partial, hunks: [restored(first), accepted(second)] }, { ...image, status: "accepted" },
    ));
    command.mockResolvedValueOnce({
      state: "comparison", partial: true, kind: "text", path: file.path, hunks: [{ ...first, after: "manual" }],
    }).mockResolvedValueOnce({ state: "accepted" });
    await screen.findByText("now");
    fireEvent.click(part(2));
    fireEvent.click(whole(image.path));
    expect(button("还原所选…")).toBeDisabled();
    fireEvent.click(button("查看当前差异"));
    const box = within(await screen.findByRole("dialog", { name: "预期内容 → 当前文件" }));
    expect(box.getByText("manual")).toBeVisible();
    expect(box.getByText(/当前文件与预期内容不同/)).toBeVisible();
    expect(box.queryByRole("checkbox")).toBeNull();
    fireEvent.click(button("知道了"));
    await waitFor(() => expect(button("查看当前差异")).toHaveFocus());
    fireEvent.click(button("接受所选"));
    expect(await screen.findByText("审查结果已更新。")).toBeVisible();
    await screen.findByText("now");
    expect(command).toHaveBeenLastCalledWith({ ...query, action: "accept", fileIds: ["image"], parts: parts("h/2") });
    expect(load).toHaveBeenCalledTimes(2);
    expect(onApplied).not.toHaveBeenCalled();
    expect(chooser()).toHaveFocus();
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(button("重新审查 · 区块 2 · " + file.path)).toBeEnabled();
    expect(screen.queryByRole("button", { name: "重新审查 · " + file.path })).toBeNull();
  });

  it.each(["whole", "all", "part"])("接受后按当前版本重新审查 %s，焦点回到对应选择框", async (kind) => {
    const hunks = file.hunks.map((hunk) => kind === "whole" ? { ...hunk, id: undefined } : accepted(hunk));
    const { command, onApplied } = setup(snapshot({ ...file, status: "accepted", hunks }), snapshot(file));
    command.mockResolvedValueOnce({ state: "reopened" });
    await screen.findByText("now");
    expect(screen.getAllByRole("button", { name: /重新审查/ })).toHaveLength(kind === "whole" ? 1 : 3);
    expect(screen.queryByRole("checkbox")).toBeNull();
    const isPart = kind === "part";
    fireEvent.click(button("重新审查 · " + (isPart ? "区块 2 · " : "") + file.path));
    await waitFor(() => expect(isPart ? part(2) : whole()).toHaveFocus());
    expect(command).toHaveBeenCalledExactlyOnceWith({
      ...query, action: "reopen", ...(isPart ? { fileIds: [], parts: parts("h/2") } : { fileIds: ["file"] }),
    });
    expect(onApplied).not.toHaveBeenCalled();
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("记录更新失败不显示文件回滚，刷新版本并拒绝重复提交", async () => {
    const { command, onApplied, load } = setup(snapshot(file), { ...snapshot(file), version: "new" });
    let reply!: (result: TurnReviewResult) => void;
    command.mockReturnValueOnce(new Promise((done) => { reply = done; }));
    await screen.findByText("now");
    fireEvent.click(whole());
    const submit = button("接受所选");
    submit.focus();
    fireEvent.click(submit);
    fireEvent.click(submit);
    expect(command).toHaveBeenCalledExactlyOnceWith({ ...query, action: "accept", fileIds: ["file"] });
    expect(chooser()).toHaveFocus();
    expect(submit).toBeDisabled();
    await act(async () => reply({ state: "error", reason: "failed" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(/审查/);
    expect(screen.queryByText(/回滚/)).toBeNull();
    expect(onApplied).not.toHaveBeenCalled();
    expect(load).toHaveBeenCalledTimes(2);
    expect(whole()).toHaveAttribute("aria-checked", "false");
  });

  it("等待决定与新版本时保留展开项，不抢回焦点，也不重用旧文件或区块标识", async () => {
    const { command, load } = setup(snapshot(image, file));
    let reply!: (result: TurnReviewResult) => void;
    let refresh!: (result: TurnReviewView) => void;
    command.mockReturnValueOnce(new Promise((done) => { reply = done; })).mockResolvedValueOnce({ state: "accepted" });
    load.mockReturnValueOnce(new Promise((done) => { refresh = done; }));
    fireEvent.click(await screen.findByRole("button", { name: file.path }));
    fireEvent.click(part(2));
    fireEvent.click(button("接受所选"));
    const title = button(file.path);
    title.focus();
    await act(async () => reply({ state: "accepted" }));
    expect(title).toHaveFocus();
    expect(part(1)).toBeDisabled();
    expect(button("接受所选")).toBeDisabled();
    expect(command).toHaveBeenCalledOnce();
    const fresh = { ...file, id: "new-file", hunks: [{ ...first, id: "new-part" }, accepted(second)] };
    await act(async () => refresh({ ...snapshot(image, fresh), version: "second" }));
    expect(title).toHaveAttribute("aria-expanded", "true");
    fireEvent.click(part(1));
    fireEvent.click(button("接受所选"));
    await screen.findByText("审查结果已更新。");
    expect(command).toHaveBeenLastCalledWith({
      ...query, action: "accept", version: "second", fileIds: [], parts: [{ fileId: "new-file", hunkIds: ["new-part"] }],
    });
  });

  it("仅用可操作标识显示控件，不把历史引用当成命令，旧轮保留决定标识", async () => {
    const noIds = { ...file, hunks: file.hunks.map((hunk) => ({ ...hunk, id: undefined })) };
    const { panel, props } = setup(snapshot(noIds));
    await screen.findByText("now");
    expect(screen.getAllByRole("checkbox")).toEqual([whole()]);
    expect(screen.getByText("选择要处理的文件")).toBeVisible();
    panel.rerender(<TurnReviewPanel {...props} historyRevision={1}
      load={async () => ({ ...snapshot({ ...partial, hunks: [restored(first), accepted(second)] }), inherited: true })} />);
    await screen.findByText("now");
    expect(screen.getByText("已还原")).toBeVisible();
    expect(screen.getByText("已接受")).toBeVisible();
    expect(screen.queryByRole("checkbox")).toBeNull();
    expect(screen.queryByRole("button", { name: /重新审查|还原所选|接受所选/ })).toBeNull();
  });

  it("切换语言保留选择，切换会话不应用旧的接受回执", async () => {
    const { panel, props, command, onApplied } = setup();
    let reply!: (result: TurnReviewResult) => void;
    command.mockReturnValueOnce(new Promise((done) => { reply = done; }));
    await screen.findByText("now");
    fireEvent.click(part(1));
    panel.rerender(<TurnReviewPanel {...props} t={createT("en-US")} />);
    expect(screen.getByText("1 hunk selected")).toBeVisible();
    expect(button("Restore hunks…")).toBeEnabled();
    fireEvent.click(button("Accept selected"));
    panel.rerender(<TurnReviewPanel {...props} sessionId="other" />);
    await screen.findByText("now");
    await act(async () => reply({ state: "accepted" }));
    expect(screen.queryByText("审查结果已更新。")).toBeNull();
    expect(onApplied).not.toHaveBeenCalled();
    expect(whole()).toHaveAttribute("aria-checked", "false");
  });
});

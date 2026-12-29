// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ChatMessage } from "../../../../shared/ipc";
import type { TurnReviewFile, TurnReviewQuery, TurnReviewView } from "../../../../shared/turnReviewIpc";
import { turnReviewEnUS, turnReviewZhCN } from "../../lib/turnReviewI18n";
import { uiRefreshEn, uiRefreshZh } from "../../lib/uiRefreshI18n";
import { TurnReviewPanel } from "./TurnReviewPanel";

afterEach(cleanup);

const dictionary = (entries: Record<string, string>) => (key: string) => entries[key] ?? key;
const t = dictionary({ ...turnReviewZhCN, ...uiRefreshZh, "chat.history.retry": "重试" });
const en = dictionary({ ...turnReviewEnUS, ...uiRefreshEn, "chat.history.retry": "Retry" });
function message(id: string, text?: string): ChatMessage {
  return { id, role: text ? "user" : "assistant", parts: text ? [{ type: "text", text }] : [], createdAt: 0 };
}
const messages: ChatMessage[] = [
  message("q1", "First\n request"), message("a1"),
  message("q2", "Second"), message("a2"),
  message("q3", "Still running"), { ...message("a3"), streaming: true },
];
const edited: TurnReviewFile = {
  path: "src/entry.ts", sources: ["edit", "write"], kind: "text", change: "modified",
  hunks: [
    { ref: "left", oldStart: 4, newStart: 4, before: "old\r\n", after: "new\r\n\r\n", context: ["not changed"] },
    { ref: "right", oldStart: 28, newStart: 29, before: "gone", after: "keep", context: [] },
  ],
};
const created: TurnReviewFile = {
  path: "tests/entry.test.ts", sources: ["write"], kind: "text", change: "created",
  hunks: [{ ref: "add", oldStart: 1, newStart: 1, before: "", after: "added\n", context: [] }],
};
const data: TurnReviewView = { state: "recorded", files: [edited, created], issues: [] };
const props = {
  t, sessionId: "session", messages, target: { messageId: "a2", sequence: 1 },
  load: async (_query: TurnReviewQuery) => data, children: <button>project action</button>,
};
const button = (name: string | RegExp) => screen.getByRole("button", { name });
const tab = (name: string) => screen.getByRole("tab", { name });
const chooser = () => button(/^选择轮次/);
const filter = () => screen.getByRole("textbox", { name: "按文件路径筛选" });
const enter = (value: string) => fireEvent.change(filter(), { target: { value } });

describe("按轮审查的范围和轮次", () => {
  it("工作区默认保留原操作，无轮次时不向宿主查询，方向键和首尾键选中对应范围", () => {
    const load = vi.fn(props.load);
    render(<TurnReviewPanel {...props} target={undefined} messages={messages.slice(-2)} load={load} />);
    expect(tab("工作区")).toHaveAttribute("aria-selected", "true");
    expect(button("project action")).toBeVisible();
    fireEvent.keyDown(tab("工作区"), { key: "ArrowRight" });
    expect(tab("本次对话")).toHaveFocus();
    expect(screen.getByText("暂无已结束的轮次")).toBeVisible();
    expect(screen.queryByText("project action")).toBeNull();
    fireEvent.keyDown(tab("本次对话"), { key: "End" });
    expect(tab("工作区")).toHaveFocus();
    fireEvent.keyDown(tab("工作区"), { key: "Home" });
    expect(tab("本次对话")).toHaveFocus();
    fireEvent.keyDown(tab("本次对话"), { key: "ArrowLeft" });
    expect(button("project action")).toBeVisible();
    expect(load).not.toHaveBeenCalled();
  });

  it("仅按助手标识查询，排除流式轮次，切换范围保留选择，同一聊天入口可再次定位", async () => {
    const load = vi.fn(props.load);
    const view = render(<TurnReviewPanel {...props} load={load} />);
    await screen.findByText("new");
    expect(load).toHaveBeenCalledExactlyOnceWith({ sessionId: "session", messageId: "a2" });
    expect(chooser()).toHaveFocus();
    expect(chooser()).toHaveTextContent("第 2 轮 · Second");
    fireEvent.keyDown(chooser(), { key: "ArrowDown" });
    const popup = within(screen.getByRole("dialog"));
    const first = popup.getByRole("button", { name: "第 1 轮 · First request" });
    expect(popup.getAllByRole("button")).toHaveLength(2);
    const latest = popup.getByRole("button", { name: "第 2 轮 · Second" });
    await waitFor(() => expect(latest).toHaveFocus());
    fireEvent.keyDown(latest, { key: "End" });
    expect(first).toHaveFocus();
    fireEvent.click(first);
    await waitFor(() => expect(chooser()).toHaveFocus());
    expect(load).toHaveBeenLastCalledWith({ sessionId: "session", messageId: "a1" });
    view.rerender(<TurnReviewPanel {...props} load={load} target={{ messageId: "", sequence: 2 }} />);
    expect(tab("工作区")).toHaveAttribute("aria-selected", "true");
    fireEvent.click(tab("本次对话"));
    expect(chooser()).toHaveTextContent("第 1 轮");
    fireEvent.click(tab("工作区"));
    view.rerender(<TurnReviewPanel {...props} load={load} target={{ messageId: "a2", sequence: 3 }} />);
    expect(chooser()).toHaveTextContent("第 2 轮");
    fireEvent.click(tab("工作区"));
    view.rerender(<TurnReviewPanel {...props} load={load} target={{ messageId: "a2", sequence: 4 }} />);
    await screen.findByText("new");
    expect(chooser()).toHaveFocus();
  });

  it("切换语言不重发请求，旧轮与同名其他会话的迟到结果不能覆盖当前内容", async () => {
    const resolve: Array<(value: TurnReviewView) => void> = [];
    const load = vi.fn(() => new Promise<TurnReviewView>((done) => resolve.push(done)));
    const view = render(<TurnReviewPanel {...props} load={load} />);
    expect(screen.getByRole("status")).toHaveTextContent("正在核对");
    const target = { messageId: "a1", sequence: 2 };
    view.rerender(<TurnReviewPanel {...props} load={load} target={target} />);
    view.rerender(<TurnReviewPanel {...props} sessionId="other" load={load} target={target} />);
    expect(load).toHaveBeenCalledTimes(3);
    await act(async () => resolve[2]!({ ...data, files: [created] }));
    await act(async () => { resolve[0]!(data); resolve[1]!(data); });
    expect(screen.queryByText(edited.path)).toBeNull();
    enter("entry");
    view.rerender(<TurnReviewPanel {...props} t={en} sessionId="other" load={() => load()} target={{ ...target }} />);
    expect(screen.getByRole("textbox", { name: "Filter by file path" })).toHaveValue("entry");
    expect(button(/^Choose turn/)).toHaveTextContent("Turn 1 · First request");
    expect(load).toHaveBeenCalledTimes(3);
  });

  it("消息被重发截断时清除旧文件，不能把请求转到另一个轮次", async () => {
    const load = vi.fn(props.load);
    const view = render(<TurnReviewPanel {...props} load={load} />);
    await screen.findByText("new");
    view.rerender(<TurnReviewPanel {...props} messages={messages.slice(0, 2)} load={load} />);
    expect(screen.queryByText("new")).toBeNull();
    expect(screen.getByText(turnReviewZhCN["turnReview.removedTurn"])).toBeVisible();
    expect(load).toHaveBeenCalledOnce();
  });

  it("重发插话后助手展示编号相同也须刷新，普通新增回复不影响已打开的轮次", async () => {
    const load = vi.fn(props.load).mockResolvedValueOnce(data).mockResolvedValueOnce({ state: "missing", files: [], issues: [] });
    const view = render(<TurnReviewPanel {...props} load={load} historyRevision={0} />);
    await screen.findByText("new");
    view.rerender(<TurnReviewPanel {...props} messages={messages.slice(0, 5)} load={load} historyRevision={0} />);
    expect(load).toHaveBeenCalledOnce();
    view.rerender(<TurnReviewPanel {...props} load={load} historyRevision={1} />);
    expect(screen.queryByText("new")).toBeNull();
    expect(await screen.findByText("此轮没有文件快照")).toBeVisible();
    expect(load).toHaveBeenCalledTimes(2);
    expect(chooser()).toHaveTextContent("第 2 轮");
  });

  it("指定文件按完整相对路径展开和定位，相似路径不匹配，也不将路径发往宿主", async () => {
    const load = vi.fn(props.load);
    const target = { ...props.target, path: created.path };
    const view = render(<TurnReviewPanel {...props} target={target} load={load} />);
    const hit = await screen.findByRole("button", { name: created.path });
    expect(hit).toHaveFocus();
    expect(hit).toHaveAttribute("aria-expanded", "true");
    expect(button(edited.path)).toHaveAttribute("aria-expanded", "false");
    enter("other");
    const unknown = { ...target, sequence: 2, path: "entry.ts" };
    view.rerender(<TurnReviewPanel {...props} target={unknown} load={load} />);
    await screen.findByRole("button", { name: edited.path });
    expect(filter()).toHaveValue("");
    expect(chooser()).toHaveFocus();
    expect(button(edited.path)).toHaveAttribute("aria-expanded", "false");
    expect(load.mock.calls).toEqual([
      [{ sessionId: "session", messageId: "a2" }], [{ sessionId: "session", messageId: "a2" }],
    ]);
  });

  it.each([
    ["D:/demo/studio", "./src/entry.ts"],
    ["D:/demo/studio", ".\\src\\entry.ts"],
    ["D:/demo/studio", "d:\\demo\\studio\\src//entry.ts"],
    ["D:\\demo\\studio\\", "D://demo/./studio/src///entry.ts"],
    ["/demo/studio", "/demo//studio/src/entry.ts"],
    ["\\\\server\\share\\project", "//server/share/project/src/entry.ts"],
  ])("项目 %s 的摘要入口 %s 精确定位，宿主查询不含路径", async (workspaceRoot, path) => {
    const load = vi.fn(props.load);
    render(<TurnReviewPanel {...props} target={{ ...props.target, path }} workspaceRoot={workspaceRoot} load={load} />);
    const hit = await screen.findByRole("button", { name: edited.path });
    expect(hit).toHaveAttribute("aria-expanded", "true");
    expect(hit).toHaveFocus();
    expect(load).toHaveBeenCalledExactlyOnceWith({ sessionId: "session", messageId: "a2" });
  });

  it.each([
    "D:/demo/studio-old/src/entry.ts", "C:/demo/studio/src/entry.ts", "D:src/entry.ts",
    "../src/entry.ts", "D:/demo/studio/../studio/src/entry.ts", "other/src/entry.ts",
    "/src/entry.ts", "D:/demo/studio/src/ENTRY.ts",
  ])("拒绝越界和近似路径 %s，不猜测相同文件名", async (path) => {
    render(<TurnReviewPanel {...props} target={{ ...props.target, path }} workspaceRoot="D:/demo/studio" />);
    const file = await screen.findByRole("button", { name: edited.path });
    expect(file).toHaveAttribute("aria-expanded", "false");
    expect(chooser()).toHaveFocus();
  });

  it("收起侧栏仅移除入口标记，不应在隐藏状态重发请求", async () => {
    const load = vi.fn(props.load);
    const view = render(<TurnReviewPanel {...props} load={load} />);
    await screen.findByText("new");
    view.rerender(<TurnReviewPanel {...props} load={load} target={undefined} />);
    expect(load).toHaveBeenCalledOnce();
  });

  it("从空历史等到首轮后，后续流式消息结束不会替换正在审查的轮次", async () => {
    const load = vi.fn(props.load);
    const view = render(<TurnReviewPanel {...props} load={load} messages={[]} target={undefined} />);
    fireEvent.click(tab("本次对话"));
    view.rerender(<TurnReviewPanel {...props} load={load} messages={messages.slice(0, 2)} target={undefined} />);
    await screen.findByText("new");
    view.rerender(<TurnReviewPanel {...props} load={load} target={undefined} />);
    expect(chooser()).toHaveTextContent("第 1 轮");
    expect(load).toHaveBeenCalledExactlyOnceWith({ sessionId: "session", messageId: "a1" });
  });
});

describe("文件记录与净差异", () => {
  it("只计实际增删行，保留空行和新旧行号，支持展开及收起，完全不展示写入操作", async () => {
    const { container } = render(<TurnReviewPanel {...props} />);
    await screen.findByText("new");
    expect(button(edited.path)).toHaveAttribute("aria-expanded", "true");
    expect(button(created.path)).toHaveAttribute("aria-expanded", "false");
    expect(screen.getByRole("img", { name: "4 行新增，2 行删除" })).toBeVisible();
    expect(screen.getByText("gone").closest(".diff-line-del")).toHaveTextContent("28");
    expect(screen.getByText("keep").closest(".diff-line-add")).toHaveTextContent("29");
    expect(container.querySelectorAll(".diff-line-add")).toHaveLength(3);
    expect(container.querySelectorAll(".diff-line-del")).toHaveLength(2);
    expect(screen.queryByText("not changed")).toBeNull();
    fireEvent.click(button(edited.path));
    expect(screen.queryByText("new")).toBeNull();
    fireEvent.click(button(created.path));
    expect(screen.getByText("added")).toBeVisible();
    expect(screen.getByText("新增")).toBeVisible();
    expect(screen.queryByRole("checkbox")).toBeNull();
    expect(screen.queryByRole("button", { name: /还原|接受|暂存|提交/ })).toBeNull();
  });

  it("路径筛选忽略大小写并更新可见计数，Esc 先清空输入，空结果可恢复并回焦", async () => {
    const outer = vi.fn();
    render(<div onKeyDown={outer}><TurnReviewPanel {...props} /></div>);
    await screen.findByText("new");
    enter(" TESTS/ ");
    expect(screen.getByText(/已核实的文件.*1 \/ 2/)).toBeVisible();
    expect(screen.queryByText(edited.path)).toBeNull();
    expect(screen.queryByRole("img", { name: "4 行新增，2 行删除" })).toBeNull();
    fireEvent.keyDown(filter(), { key: "Escape" });
    expect(outer).not.toHaveBeenCalled();
    expect(filter()).toHaveValue("");
    fireEvent.keyDown(filter(), { key: "Escape" });
    expect(outer).toHaveBeenCalledOnce();
    enter("unknown");
    expect(screen.getByText("未找到匹配的路径")).toBeVisible();
    fireEvent.click(screen.getByText("清空筛选"));
    expect(filter()).toHaveFocus();
    expect(screen.getByText("new")).toBeVisible();
  });

  it("来源与范围展示整轮文件，关闭后焦点回到说明按钮", async () => {
    render(<TurnReviewPanel {...props} />);
    await screen.findByText("new");
    enter("tests");
    const trigger = button("来源与范围");
    fireEvent.click(trigger);
    const dialog = within(screen.getByRole("dialog", { name: "来源与范围" }));
    expect(dialog.getByText(edited.path)).toBeVisible();
    expect(dialog.getByText(created.path)).toBeVisible();
    expect(dialog.getByText(/编辑工具.*写入工具/)).toBeVisible();
    expect(dialog.getByRole("button", { name: "知道了" })).toHaveFocus();
    fireEvent.keyDown(document, { key: "Escape" });
    await waitFor(() => expect(trigger).toHaveFocus());
    expect(filter()).toHaveValue("tests");
  });

  it.each(["binary", "large", "empty"] as const)("非文本或无正文类型 %s 只说明来源和操作，不虚构行数", async (kind) => {
    const path = "deep/nested/project/old/long-file-name.bin";
    const file: TurnReviewFile = { ...edited, path, kind, change: "deleted", hunks: [] };
    render(<TurnReviewPanel {...props} load={async () => ({ ...data, files: [file] })} />);
    expect(await screen.findByTitle(path)).toBeVisible();
    expect(button(path)).toHaveTextContent(t("turnReview." + kind));
    expect(screen.getByText("已删除")).toBeVisible();
    expect(screen.getByText("无文本差异预览。")).toBeVisible();
    expect(screen.queryByRole("img")).toBeNull();
  });
});

describe("快照状态", () => {
  it.each([
    ["missing", "此轮没有文件快照"],
    ["recorded", "未改动文件"],
  ] as const)("无文件时区分 %s，保留切回原工作区的入口", async (state, label) => {
    render(<TurnReviewPanel {...props} load={async () => ({ state, files: [], issues: [] })} />);
    expect(await screen.findByText(label)).toBeVisible();
    expect(screen.queryByRole("textbox")).toBeNull();
    fireEvent.click(button("查看工作区"));
    expect(tab("工作区")).toHaveFocus();
    expect(button("project action")).toBeVisible();
  });

  it("读取失败不展示服务端原始异常，重试后仍明确区分部分记录与确无改动", async () => {
    const issues = ["unverified", "ignored", "limit", "interrupted", "changed", "storage"] as const;
    const load = vi.fn(props.load).mockRejectedValueOnce(new Error("private-error"))
      .mockResolvedValueOnce({ state: "recorded", files: [], issues: [...issues] });
    render(<TurnReviewPanel {...props} load={load} />);
    expect(await screen.findByRole("alert")).toHaveTextContent("无法读取这轮的文件记录");
    expect(document.body).not.toHaveTextContent("private-error");
    fireEvent.click(button("重试"));
    expect(await screen.findByText("暂无可核实的文件记录")).toBeVisible();
    for (const issue of issues) expect(screen.getByText(t("turnReview.issue." + issue))).toBeVisible();
    expect(screen.queryByText("未改动文件")).toBeNull();
    expect(chooser()).toHaveFocus();
    expect(load).toHaveBeenCalledTimes(2);
  });

  it.each(["missing", "recorded"] as const)("分叉标记不掩盖空列表的真实原因 %s", async (state) => {
    render(<TurnReviewPanel {...props} load={async () => ({ state, inherited: true, files: [], issues: [] })} />);
    expect(await screen.findByText(t("turnReview.inherited"))).toBeVisible();
    expect(screen.getByText(state === "missing" ? "此轮没有文件快照" : "未改动文件")).toBeVisible();
  });

  it("分叉继承和中断提示与仍可核实的历史差异并存", async () => {
    render(<TurnReviewPanel {...props} load={async () => ({ ...data, inherited: true, issues: ["interrupted"] })} />);
    await screen.findByText("new");
    expect(screen.getByText(t("turnReview.inherited"))).toBeVisible();
    expect(screen.getByText(t("turnReview.issue.interrupted"))).toBeVisible();
    expect(screen.getByText("只读")).toBeVisible();
  });
});

// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { ChatMessage, HarnessSettings } from "../../../shared/ipc";
import { ChatView } from "./ChatView";
import { createT, zhCN } from "../lib/i18n";
import { createComposerDrafts } from "../state/composerDrafts";

// jsdom 无布局：贴底滚动（scrollTo/scrollIntoView）打桩为 no-op。
beforeAll(() => {
  Element.prototype.scrollIntoView = () => {};
  Element.prototype.scrollTo = () => {};
});

afterEach(cleanup);

const t = (key: string) => zhCN[key] ?? key;

function message(overrides: Partial<ChatMessage> & { id: string; role: "user" | "assistant" }): ChatMessage {
  return { parts: [{ type: "text", text: "hello" }], createdAt: 1, ...overrides } as ChatMessage;
}

const emptyActivity = {
  todos: { done: 0, total: 0 },
  runs: { running: 0, finished: 0, failed: 0, finishedThisTurn: false },
};
const emptyRuns = { running: [], finished: [] };

/** 最小合法设置（Composer/ModelPicker 需要 profiles 等必填键）。 */
function settingsWith(overrides: Partial<HarnessSettings>): HarnessSettings {
  return {
    profiles: [],
    activeProfileId: "",
    activeModel: "",
    workspaceRoot: "",
    permissionMode: "ask",
    ...overrides,
  };
}

function chatElement(messages: ChatMessage[], extra: Partial<Parameters<typeof ChatView>[0]> = {}) {
  return (
    <ChatView
      t={t}
      messages={messages}
      streaming={false}
      permission={null}
      question={null}
      settings={null}
      onPatchSettings={() => {}}
      onSend={() => {}}
      onEditResend={() => {}}
      onStop={() => {}}
      onPermissionRespond={() => {}}
      onQuestionRespond={() => {}}
      activity={emptyActivity}
      runsDetail={emptyRuns}
      turnStartedAt={1}
      onOpenDockTab={() => {}}
      {...extra}
    />
  );
}

function renderChat(messages: ChatMessage[], extra: Partial<Parameters<typeof ChatView>[0]> = {}) {
  return render(chatElement(messages, extra));
}

describe("ChatView", () => {
  it.each(["zh-CN", "en-US"])("%s 读取失败和重试期间不可执行操作，草稿与附件保留，恢复后可继续发送", (lang) => {
    const translate = createT(lang);
    const drafts = createComposerDrafts();
    const source = { key: "fixture", mediaType: "text/plain", byteLength: 7 };
    drafts.write("source", { text: "draft", attachments: [{
      part: { type: "attachment", name: "sample.txt", source, representations: [{ kind: "text", content: source }] },
      preview: { kind: "text" }, warnings: [],
    }] });
    const props = { t: translate, sessionId: "source", composerDrafts: drafts, onSend: vi.fn(), onForkMessage: vi.fn() };
    const retry = vi.fn();
    const recovery = (pending: boolean) => ({ ...props, historyRecovery: { pending, retry } });
    const view = renderChat([], recovery(false));
    const alert = screen.getByRole("alert");
    expect(alert).toHaveTextContent(translate("chat.history.failed"));
    expect(screen.getByTestId("chat-timeline")).not.toHaveTextContent(/还没有消息|no messages yet/);
    const field = screen.getByRole("textbox");
    const send = screen.getByRole("button", { name: translate("chat.send") });
    expect(send).toBeDisabled();
    expect(send).toHaveAttribute("aria-describedby", alert.id);
    expect(field).toHaveValue("draft");
    fireEvent.change(field, { target: { value: "kept" } });
    fireEvent.keyDown(field, { key: "Enter" });
    const button = screen.getByRole("button", { name: translate("chat.history.retry") });
    button.focus();
    fireEvent.click(button);
    expect(retry).toHaveBeenCalledOnce();
    view.rerender(chatElement([], recovery(true)));
    expect(screen.getByText(translate("chat.history.retrying"))).toHaveFocus();
    expect(screen.queryByRole("button", { name: translate("chat.history.retry") })).toBeNull();
    fireEvent.keyDown(field, { key: "Enter" });
    expect(field).toHaveValue("kept");
    expect(send).toBeDisabled();
    expect(screen.getByText("sample.txt")).toBeVisible();
    expect(props.onSend).not.toHaveBeenCalled();
    const messages = [message({ role: "user", id: "first" })];
    view.rerender(chatElement(messages, recovery(false)));
    expect(screen.queryByRole("button", { name: translate("chat.edit") })).toBeNull();
    expect(screen.queryByRole("button", { name: translate("chat.fork.menu") })).toBeNull();
    const again = screen.getByRole("button", { name: translate("chat.history.retry") });
    expect(again).toHaveFocus();
    fireEvent.click(again);
    view.rerender(chatElement(messages, recovery(true)));
    view.rerender(chatElement(messages, props));
    expect(field).toHaveFocus();
    expect(field).toHaveValue("kept");
    expect(send).toBeEnabled();
    expect(send).not.toHaveAttribute("aria-describedby");
    fireEvent.keyDown(field, { key: "Enter" });
    expect(props.onSend).toHaveBeenCalledExactlyOnceWith("kept", [expect.objectContaining({ name: "sample.txt" })]);
  });

  it("重试期间保留停止操作，迟到的结果不从其他控件抢焦点", () => {
    const onStop = vi.fn();
    const view = (pending?: boolean) => (
      <><button>other</button>{chatElement([], {
        streaming: true, onStop, sessionId: "s1",
        historyRecovery: pending === undefined ? undefined : { pending, retry: vi.fn() },
      })}</>
    );
    const { rerender } = render(view(false));
    fireEvent.click(screen.getByRole("button", { name: "重试" }));
    rerender(view(true));
    const stop = screen.getByRole("button", { name: t("chat.stop") });
    expect(stop).toBeEnabled();
    fireEvent.click(stop);
    expect(onStop).toHaveBeenCalledOnce();
    const other = screen.getByRole("button", { name: "other" });
    other.focus();
    rerender(view());
    expect(other).toHaveFocus();
  });

  it.each([
    ["zh-CN", "这个会话还没有消息。", "当前没有可分叉的消息。", "尚无新增调用"],
    ["en-US", "This chat has no messages yet.", "There is no history to fork yet.", "No new calls"],
  ])("%s 空分叉解释没有历史与新增调用，不提供分叉入口", (locale, title, hint, costText) => {
    renderChat([], {
      t: createT(locale), sessionId: "child", isFork: true, onForkMessage: vi.fn(),
      cost: { turns: [], pricedTurns: 0, totalTurns: 0 },
    });
    const timeline = screen.getByTestId("chat-timeline");
    expect(timeline).toHaveTextContent(title);
    expect(timeline).toHaveTextContent(hint);
    expect(timeline).toHaveTextContent(costText);
    expect(within(timeline).queryByRole("button", { name: createT(locale)("chat.fork.menu") })).toBeNull();
    expect(screen.queryByTestId("chat-cost-coverage")).toBeNull();
  });

  it("加载会话历史时不提前展示空会话提示", () => {
    const onSend = vi.fn();
    renderChat([], { sessionId: "child", isFork: true, historyLoading: true, onSend });
    expect(screen.queryByText("这个会话还没有消息。")).toBeNull();
    const field = screen.getByRole("textbox");
    fireEvent.change(field, { target: { value: "initial" } });
    fireEvent.keyDown(field, { key: "Enter" });
    expect(field).toHaveValue("initial");
    expect(screen.getByRole("button", { name: t("chat.send") })).toBeDisabled();
    expect(onSend).not.toHaveBeenCalled();
  });

  it("空的普通会话只显示操作说明，回复开始后不再出现", () => {
    const empty = renderChat([], { sessionId: "source" });
    expect(screen.getByTestId("chat-timeline")).toHaveTextContent("这个会话还没有消息。");
    expect(screen.queryByText("尚无新增调用")).toBeNull();
    empty.unmount();
    renderChat([], { sessionId: "source", streaming: true });
    expect(screen.queryByText("这个会话还没有消息。")).toBeNull();
  });

  it("只在用户消息上提供分叉入口，保留复制和末条编辑", async () => {
    const onForkMessage = vi.fn();
    renderChat([
      message({ id: "first", role: "user" }), message({ id: "answer", role: "assistant" }),
      message({ id: "last", role: "user" }),
    ], { onForkMessage });
    const actions = screen.getAllByRole("button", { name: "更多消息操作" });
    expect(actions).toHaveLength(2);
    expect(screen.getByRole("button", { name: zhCN["chat.edit"] })).toBeInTheDocument();
    fireEvent.click(actions[0]);
    fireEvent.click(await screen.findByRole("menuitem", { name: /从这里分叉/ }));
    expect(onForkMessage).toHaveBeenCalledExactlyOnceWith("first");
  });

  it("创建进度仅随来源会话显示，切换后仍禁止重复分叉", async () => {
    const props = { onForkMessage: vi.fn(), forkPending: true, forkInProgress: true };
    const messages = [message({ id: "source", role: "user" })];
    const view = renderChat(messages, props);
    const progress = screen.getByRole("status");
    expect(progress).toHaveTextContent("正在创建分叉…");
    expect(progress.parentElement).toHaveClass("max-w-(--layout-timeline-max)", "px-(--layout-chat-padding)");
    expect(screen.getByRole("status")).toHaveTextContent("保留这条消息及之前的记录");
    view.unmount();
    renderChat(messages, { ...props, forkInProgress: false });
    expect(screen.queryByText("保留这条消息及之前的记录")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "更多消息操作" }));
    const busy = await screen.findByRole("menuitem");
    expect(busy).toHaveAttribute("aria-disabled", "true");
    fireEvent.click(busy);
    expect(props.onForkMessage).not.toHaveBeenCalled();
  });
  it("渲染用户气泡、助手正文与工具时间线", () => {
    const messages: ChatMessage[] = [
      message({ id: "u1", role: "user" }),
      {
        ...message({ id: "a1", role: "assistant", streaming: false }),
        parts: [
          { type: "thinking", text: "想一想" },
          { type: "toolCall", id: "c1", toolName: "Edit", args: { file_path: "D:/x/app.css", old_string: "a", new_string: "b" } },
          { type: "toolResult", toolCallId: "c1", content: "ok", isError: false },
          { type: "text", text: "完成了" },
        ],
        completion: { finishReason: "stop", aborted: false },
      } as ChatMessage,
    ];
    renderChat(messages, {
      activity: {
        ...emptyActivity,
        changes: { changedFiles: 2, additions: 7, deletions: 3 },
      },
    });
    expect(screen.getByText("hello")).toBeTruthy();
    expect(screen.getByText("完成了")).toBeTruthy();
    expect(screen.getByText("app.css")).toBeTruthy();
    expect(screen.getByText("思考")).toBeTruthy();
    expect(screen.getByText("持续了几秒")).toBeTruthy();
    // 旧右上浮动面板退场；文件变更出现在输入卡上方的新胶囊行。
    expect(screen.queryByText("Git 工具")).toBeNull();
    expect(screen.getByText("2 个文件变更")).toBeTruthy();
    expect(screen.getByText("+7")).toBeTruthy();
  });

  it("分叉切口前复制的助手消息不提供中断续跑", () => {
    renderChat([
      message({ id: "old", role: "assistant" }),
      message({ id: "cut", role: "user" }),
    ], { sessionId: "fork", isFork: true });
    expect(screen.queryByRole("button", { name: "继续" })).toBeNull();
  });

  it("末轮中断（无 completion）显示「继续」pill 并发送续跑提示词", () => {
    const onSend = vi.fn();
    renderChat(
      [message({ id: "u1", role: "user" }), message({ id: "a1", role: "assistant", streaming: false })],
      { onSend },
    );
    fireEvent.click(screen.getByRole("button", { name: "继续" }));
    expect(onSend).toHaveBeenCalledWith(zhCN["chat.continue.prompt"], []);
  });

  it("最近一条用户消息编辑重发走 onEditResend（携带消息 id），不走普通发送", () => {
    const onSend = vi.fn();
    const onEditResend = vi.fn();
    renderChat(
      [
        message({ id: "u1", role: "user" }),
        message({ id: "a1", role: "assistant", streaming: false }),
        message({ id: "u2", role: "user", parts: [{ type: "text", text: "改我" }] }),
      ],
      { onSend, onEditResend },
    );
    fireEvent.click(screen.getByRole("button", { name: zhCN["chat.edit"] }));
    const area = screen.getByRole("textbox", { name: zhCN["chat.edit"] }) as HTMLTextAreaElement;
    fireEvent.change(area, { target: { value: "改好了" } });
    fireEvent.click(screen.getByRole("button", { name: zhCN["chat.edit.send"] }));
    expect(onEditResend).toHaveBeenCalledWith("u2", "改好了");
    expect(onSend).not.toHaveBeenCalled();
  });

  it("末轮完成或流式中不显示「继续」pill", () => {
    renderChat([
      message({ id: "u1", role: "user" }),
      { ...message({ id: "a1", role: "assistant", streaming: false }), completion: { finishReason: "stop", aborted: false } },
    ]);
    expect(screen.queryByRole("button", { name: "继续" })).toBeNull();
    cleanup();
    renderChat([message({ id: "u1", role: "user" })], { streaming: true });
    expect(screen.queryByRole("button", { name: "继续" })).toBeNull();
  });

  it("流式时时间线最底部渲染等待行（转圈 + 耐心等待提示）", () => {
    renderChat([message({ id: "u1", role: "user" })], { streaming: true });
    expect(screen.getByTestId("chat-waiting")).toBeTruthy();
    expect(screen.getByText(zhCN["chat.waiting.0"])).toBeTruthy();
  });

  it("非流式不渲染等待行", () => {
    renderChat([message({ id: "u1", role: "user" })]);
    expect(screen.queryByTestId("chat-waiting")).toBeNull();
  });

  it("空活动不渲染胶囊行，也不占高度", () => {
    renderChat([message({ id: "u1", role: "user" })]);
    expect(screen.queryByTestId("capsule-row")).toBeNull();
    expect(screen.queryByRole("complementary")).toBeNull();
    expect(screen.queryByText("Git 工具")).toBeNull();
  });

  it("仅有待办清单（非 Git）时胶囊行出现，点进程胶囊显示明细", () => {
    renderChat([message({ id: "u1", role: "user" })], {
      activity: { ...emptyActivity, todos: { done: 0, total: 1 } },
      todosDetail: [{ content: "任务一", status: "pending" }],
    });
    expect(screen.getByText("处理中")).toBeTruthy();
    expect(screen.queryByRole("listitem")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "已完成 0 项，共 1 项" }));
    expect(screen.getByRole("listitem")).toHaveTextContent("任务一");
  });

  it("对话滚动区只给底部装饰覆盖层加渐隐，不给滚动容器加遮罩", () => {
    const { container } = renderChat([message({ id: "u1", role: "user" })]);
    const fade = screen.getByTestId("chat-scroll-fade");
    expect(fade.className).toContain("pointer-events-none");
    expect(fade.className).toContain("h-(--space-6)");
    expect(fade.className).toContain("mask-image");
    const scroller = container.querySelector(".overflow-y-auto")!;
    expect(scroller.className).not.toContain("mask-image");
    expect(scroller.getAttribute("style")).not.toContain("mask-image");
    expect(screen.getByTestId("chat-timeline").firstElementChild!.className).toContain("pt-6");
  });

  it("权限请求渲染批准卡并响应", async () => {
    const onPermissionRespond = vi.fn().mockResolvedValue({ ok: true });
    renderChat([message({ id: "u1", role: "user" })], {
      permission: {
        sessionId: "s1",
        messageId: "m1",
        requestId: "r1",
        toolName: "Edit",
        args: {},
        resource: { kind: "path", action: "write", scope: "a.ts" },
      },
      onPermissionRespond,
    });
    const dialog = screen.getByRole("alertdialog", { name: zhCN["permission.card.title"] });
    fireEvent.click(within(dialog).getByRole("button", { name: zhCN["permission.card.allow"] }));
    expect(onPermissionRespond).toHaveBeenCalledWith("r1", "allow");
  });

  it("询问卡：单选即选、多选切换、全部作答后提交、跳过回 null", () => {
    const onQuestionRespond = vi.fn();
    const view = renderChat([message({ id: "u1", role: "user" })], {
      question: {
        sessionId: "s1",
        messageId: "m1",
        requestId: "q1",
        toolName: "ask_user",
        questions: [
          {
            question: "用哪个数据库？",
            header: "数据库",
            options: [{ label: "PostgreSQL" }, { label: "SQLite" }],
          },
          {
            question: "要哪些迁移脚本？",
            multiSelect: true,
            options: [{ label: "schema" }, { label: "seed" }],
          },
        ],
      },
      onQuestionRespond,
    });
    // 未全作答时提交禁用。
    const submit = screen.getByRole("button", { name: "提交" }) as HTMLButtonElement;
    expect(submit.disabled).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: /PostgreSQL/ }));
    expect(submit.disabled).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: /schema/ }));
    fireEvent.click(screen.getByRole("button", { name: /seed/ }));
    expect(submit.disabled).toBe(false);
    fireEvent.click(submit);
    expect(onQuestionRespond).toHaveBeenCalledWith("q1", {
      answers: [
        { question: "用哪个数据库？", answers: ["PostgreSQL"] },
        { question: "要哪些迁移脚本？", answers: ["schema", "seed"] },
      ],
    });
    // 原决定已经提交，连按不允许把它再跳过一次。
    fireEvent.click(screen.getByRole("button", { name: "跳过" }));
    expect(onQuestionRespond).toHaveBeenCalledOnce();
    view.rerender(chatElement([], {
      question: {
        sessionId: "s1", messageId: "m1", requestId: "q2", toolName: "ask_user",
        questions: [{ question: "Proceed?", options: [{ label: "Yes" }, { label: "No" }] }],
      },
      onQuestionRespond,
    }));
    expect(screen.getByRole("button", { name: "提交" })).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "跳过" }));
    expect(onQuestionRespond).toHaveBeenNthCalledWith(2, "q2", null);
  });

  it("消息流设置生效：showTodos=false 隐藏 todo 行，showThinking=false 只留首个思考块", () => {
    const settings = settingsWith({ showTodos: false, showThinking: false });
    const assistant = {
      ...message({ id: "a1", role: "assistant", streaming: false }),
      parts: [
        { type: "thinking", text: "先想" },
        { type: "toolCall", id: "c1", toolName: "TodoWrite", args: { todos: [{ content: "待办一", status: "pending" }] } },
        { type: "text", text: "再想" },
        { type: "thinking", text: "后想" },
      ],
      completion: { finishReason: "stop", aborted: false },
    } as ChatMessage;
    renderChat([message({ id: "u1", role: "user" }), assistant], { settings });
    expect(screen.queryByText("待办一")).toBeNull();
    // 思考行只剩首个（label 文案只出现一次）。
    expect(screen.getAllByText(zhCN["chat.thinking.label"])).toHaveLength(1);
    expect(screen.getByText("再想")).toBeTruthy();
  });

  it("连续读取和写入分别按默认偏好分组，旧的关闭偏好仍生效", () => {
    const assistant = {
      ...message({ id: "a1", role: "assistant", streaming: false }),
      parts: [
        { type: "toolCall", id: "c1", toolName: "Read", args: { file_path: "src/a.ts" } },
        { type: "toolCall", id: "c2", toolName: "Grep", args: { pattern: "foo" } },
        { type: "toolCall", id: "c3", toolName: "Write", args: { file_path: "src/x.ts", content: "x" } },
        { type: "toolCall", id: "c4", toolName: "Edit", args: { file_path: "src/y.ts", old_string: "a", new_string: "b" } },
      ],
      completion: { finishReason: "stop", aborted: false },
    } as ChatMessage;
    const messages = [message({ id: "u1", role: "user" }), assistant];
    renderChat(messages, { settings: settingsWith({}) });
    expect(screen.getByRole("button", { name: "读取与搜索，共 2 次操作" })).toHaveAttribute("aria-expanded", "false");
    expect(screen.getByRole("button", { name: "文件更改，共 2 次操作" })).toHaveAttribute("aria-expanded", "false");
    cleanup();
    renderChat(messages, { settings: settingsWith({ groupFileChanges: false }) });
    expect(screen.getAllByTestId("tool-group-toggle")).toHaveLength(1);
    expect(screen.getAllByTestId("tool-row")).toHaveLength(2);
  });
});

it("从运行历史定位指定助手消息，只滚动一次，保留输入并支持返回", () => {
  const back = vi.fn();
  const origin = {
    anchor: { id: "check", runId: "run", mode: "chat", location: { kind: "turn", sessionId: "s", messageId: "r1", turn: 1, partial: false, fileCount: 0, changes: "empty" } },
    focus: true, backRef: { current: null }, back, openTask: vi.fn(),
    target: { kind: "turn", sessionId: "s", messageId: "r1", turn: 1, partial: false, fileCount: 0, changes: "empty" },
  } as const;
  const messages = [
    message({ id: "r1", role: "assistant", parts: [{ type: "text", text: "Chosen" }] }),
    message({ id: "r2", role: "assistant", parts: [{ type: "text", text: "Later" }] }),
  ];
  const scroll = vi.spyOn(Element.prototype, "scrollIntoView");
  try {
    const view = renderChat(messages, { sessionId: "s" });
    const field = screen.getByRole("textbox");
    fireEvent.change(field, { target: { value: "Draft" } });
    view.rerender(chatElement(messages, { sessionId: "s", automationOrigin: origin }));
    expect(document.activeElement).toHaveTextContent("Chosen");
    expect(document.activeElement).not.toHaveTextContent("Later");
    expect(scroll).toHaveBeenCalledOnce();
    expect(field).toHaveValue("Draft");
    view.rerender(chatElement([...messages], { sessionId: "s", automationOrigin: origin }));
    expect(scroll).toHaveBeenCalledOnce();
    field.focus();
    view.rerender(chatElement(messages, { sessionId: "s", automationOrigin: { ...origin, target: undefined } }));
    view.rerender(chatElement(messages, { sessionId: "s", automationOrigin: { ...origin, target: { ...origin.target } } }));
    expect(field).toHaveFocus();
    expect(scroll).toHaveBeenCalledOnce();
    fireEvent.click(screen.getByRole("button", { name: "返回运行历史" }));
    expect(back).toHaveBeenCalledOnce();
    view.rerender(chatElement(messages, { sessionId: "other", automationOrigin: origin }));
    expect(scroll).toHaveBeenCalledOnce();
  } finally { scroll.mockRestore(); }
});

it("从任务路由进入时只提供任务审查，不把累计变更当作一轮", () => {
  const openTask = vi.fn();
  const review = vi.fn();
  const origin = {
    anchor: { id: "check", runId: "run", mode: "review", location: { kind: "task", sessionId: "a", taskId: "job", routeId: "route" } },
    focus: false, backRef: { current: null }, back: vi.fn(), openTask,
    target: { kind: "task", sessionId: "a", taskId: "job", routeId: "route" },
  } as const;
  renderChat([message({ id: "r", role: "assistant" })], {
    sessionId: "a", automationOrigin: origin, onReviewTurn: review,
  });
  expect(screen.queryByRole("button", { name: /审查本轮/ })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "打开任务审查" }));
  expect(openTask).toHaveBeenCalledOnce();
  expect(review).not.toHaveBeenCalled();
});

// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AttachmentPart, ChatMessage } from "../../../shared/ipc";
import { createT } from "../lib/i18n";
import { MessageItem } from "./MessageItem";
import type { StreamDisplayOptions } from "./chat/toolGrouping";

afterEach(cleanup);

const t = (key: string) => key;

const STREAM_DEFAULTS: StreamDisplayOptions = {
  showThinking: true,
  showTodos: true,
  grouping: { explore: true, terminal: true, changes: false },
};

function message(overrides: Partial<ChatMessage> & { id: string; role: "user" | "assistant" }): ChatMessage {
  return { parts: [{ type: "text", text: "hello" }], createdAt: 1, ...overrides } as ChatMessage;
}

describe("MessageItem", () => {
  it("用户气泡悬停动作行带复制钮", () => {
    render(<MessageItem t={t} message={message({ id: "u1", role: "user" })} />);
    expect(screen.getByRole("button", { name: "chat.copy" })).toBeTruthy();
  });

  it("最近一条用户消息可编辑：Enter 或发送图标钮重发、Esc 或取消图标钮退出", () => {
    const onEditSend = vi.fn();
    render(<MessageItem t={t} message={message({ id: "u1", role: "user" })} canEdit onEditSend={onEditSend} />);
    fireEvent.click(screen.getByRole("button", { name: "chat.edit" }));
    const area = screen.getByRole("textbox", { name: "chat.edit" });
    fireEvent.change(area, { target: { value: "改成这个" } });
    fireEvent.keyDown(area, { key: "Enter" });
    expect(onEditSend).toHaveBeenCalledWith("改成这个");
    // 再次进入编辑，发送图标钮同样确认重发
    fireEvent.click(screen.getByRole("button", { name: "chat.edit" }));
    const again = screen.getByRole("textbox", { name: "chat.edit" }) as HTMLTextAreaElement;
    expect(again.value).toBe("hello");
    fireEvent.change(again, { target: { value: "用按钮发" } });
    fireEvent.click(screen.getByRole("button", { name: "chat.edit.send" }));
    expect(onEditSend).toHaveBeenCalledWith("用按钮发");
    // 第三次进入编辑：Esc 取消且不重发；取消图标钮同样退出
    fireEvent.click(screen.getByRole("button", { name: "chat.edit" }));
    fireEvent.keyDown(screen.getByRole("textbox", { name: "chat.edit" }), { key: "Escape" });
    expect(screen.queryByRole("textbox", { name: "chat.edit" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "chat.edit" }));
    fireEvent.click(screen.getByRole("button", { name: "chat.edit.cancel" }));
    expect(screen.queryByRole("textbox", { name: "chat.edit" })).toBeNull();
    expect(onEditSend).toHaveBeenCalledTimes(2);
  });

  it("编辑态保留附件条：图片在编辑视图中可见（附件随重发保留）", () => {
    const attachment: AttachmentPart = {
      type: "attachment",
      name: "shot.png",
      source: { key: `sha256:${"a".repeat(64)}`, mediaType: "image/png", byteLength: 3 },
      representations: [
        { kind: "image", content: { key: `sha256:${"b".repeat(64)}`, mediaType: "image/png", byteLength: 3 } },
      ],
    };
    const withImage = message({ id: "u1", role: "user", parts: [{ type: "text", text: "看图" }, attachment] });
    render(<MessageItem t={t} message={withImage} canEdit onEditSend={() => {}} />);
    // 非编辑态：图像直显；进入编辑态：附件条仍在（编辑改文本、附件可见）。
    expect(screen.getByRole("img", { name: "shot.png" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "chat.edit" }));
    expect(screen.getByRole("textbox", { name: "chat.edit" })).toBeTruthy();
    expect(screen.getByRole("img", { name: "shot.png" })).toBeTruthy();
  });

  it("编辑态发送图标钮在空文本（纯空白）时禁用", () => {
    render(<MessageItem t={t} message={message({ id: "u1", role: "user" })} canEdit onEditSend={() => {}} />);
    fireEvent.click(screen.getByRole("button", { name: "chat.edit" }));    const area = screen.getByRole("textbox", { name: "chat.edit" });
    fireEvent.change(area, { target: { value: "   " } });
    const send = screen.getByRole("button", { name: "chat.edit.send" }) as HTMLButtonElement;
    expect(send.disabled).toBe(true);
  });

  it("非最近一条用户消息不出编辑钮", () => {
    render(<MessageItem t={t} message={message({ id: "u1", role: "user" })} />);
    expect(screen.queryByRole("button", { name: "chat.edit" })).toBeNull();
  });

  it.each([
    { name: "historical user message", item: message({ id: "u1", role: "user" }) },
    { name: "latest editable user message", item: message({ id: "u2", role: "user" }), canEdit: true },
  ])("provides the fork menu beside copy and edit for a $name", ({ item, canEdit }) => {
    const onForkMessage = vi.fn();
    render(<MessageItem t={t} message={item} canEdit={canEdit} onEditSend={vi.fn()} onForkMessage={onForkMessage} />);
    const copy = screen.getByRole("button", { name: "chat.copy" });
    const trigger = screen.getByRole("button", { name: "chat.fork.menu" });
    expect(trigger.parentElement).toBe(copy.parentElement);
    expect(trigger).toHaveClass("size-7", "rounded-md");
    expect(trigger.querySelector(".lucide-ellipsis")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "chat.edit" }) !== null).toBe(canEdit === true);
    fireEvent.click(trigger);
    fireEvent.click(screen.getByRole("menuitem"));
    expect(onForkMessage).toHaveBeenCalledExactlyOnceWith(item.id);
  });

  it("does not render a fork trigger without a callback or for an assistant message", () => {
    const view = render(<MessageItem t={t} message={message({ id: "u1", role: "user" })} />);
    expect(screen.queryByRole("button", { name: "chat.fork.menu" })).toBeNull();
    view.rerender(<MessageItem t={t} message={message({ id: "a1", role: "assistant", streaming: false })} onForkMessage={vi.fn()} />);
    expect(screen.queryByRole("button", { name: "chat.fork.menu" })).toBeNull();
  });

  it("closes the fork menu when the bubble enters edit mode", () => {
    const onForkMessage = vi.fn();
    render(<MessageItem t={t} message={message({ id: "u1", role: "user" })} canEdit onEditSend={vi.fn()} onForkMessage={onForkMessage} />);
    fireEvent.click(screen.getByRole("button", { name: "chat.fork.menu" }));
    expect(screen.getByRole("menu")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "chat.edit" }));
    expect(screen.getByRole("textbox", { name: "chat.edit" })).toBeTruthy();
    expect(screen.queryByRole("menu")).toBeNull();
    expect(document.activeElement).toBe(screen.getByRole("textbox", { name: "chat.edit" }));
    expect(onForkMessage).not.toHaveBeenCalled();
  });

  it("keeps copy and edit working while a fork is pending", () => {
    const writeText = vi.fn(async () => undefined);
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    const onForkMessage = vi.fn();
    const onEditSend = vi.fn();
    render(
      <MessageItem
        t={t}
        message={message({ id: "u1", role: "user" })}
        canEdit
        onEditSend={onEditSend}
        onForkMessage={onForkMessage}
        forkPending
        forkRunning
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "chat.copy" }));
    expect(writeText).toHaveBeenCalledExactlyOnceWith("hello");
    fireEvent.click(screen.getByRole("button", { name: "chat.edit" }));
    const area = screen.getByRole("textbox", { name: "chat.edit" });
    fireEvent.change(area, { target: { value: "next direction" } });
    fireEvent.keyDown(area, { key: "Enter" });
    expect(onEditSend).toHaveBeenCalledExactlyOnceWith("next direction");
    expect(onForkMessage).not.toHaveBeenCalled();
  });

  it("中断的助手消息带「继续」图标钮并回调", () => {
    const onContinue = vi.fn();
    render(
      <MessageItem t={t} message={message({ id: "a1", role: "assistant", streaming: false })} continuable onContinue={onContinue} />,
    );
    fireEvent.click(screen.getByRole("button", { name: "chat.continue" }));
    expect(onContinue).toHaveBeenCalledTimes(1);
  });

  it("正常完成的助手消息不带「继续」钮", () => {
    render(<MessageItem t={t} message={message({ id: "a1", role: "assistant", streaming: false })} />);
    expect(screen.queryByRole("button", { name: "chat.continue" })).toBeNull();
  });

  it("思考显示关闭：只渲染首个思考块，后续思考段隐藏；开启时全部渲染", () => {
    // 工具边界分隔的两段思考（无边界时思考会跨正文归并为一段）。
    const parts: ChatMessage["parts"] = [
      { type: "thinking", text: "第一段" },
      { type: "text", text: "正文" },
      { type: "toolCall", id: "c1", toolName: "Read", args: {} },
      { type: "thinking", text: "第二段" },
    ];
    const thinkingMessage = message({ id: "a1", role: "assistant", streaming: false, parts });
    render(<MessageItem t={t} message={thinkingMessage} stream={{ ...STREAM_DEFAULTS, showThinking: false }} />);
    expect(screen.getAllByTitle("chat.thinking.label")).toHaveLength(1);
    cleanup();
    render(<MessageItem t={t} message={thinkingMessage} stream={STREAM_DEFAULTS} />);
    expect(screen.getAllByTitle("chat.thinking.label")).toHaveLength(2);
    cleanup();
    // 缺省 stream prop = 旧行为（全显）。
    render(<MessageItem t={t} message={thinkingMessage} />);
    expect(screen.getAllByTitle("chat.thinking.label")).toHaveLength(2);
  });

  it("交错推理流：思考与正文交替的 parts 归并成一条思考行 + 一段连续正文", () => {
    const parts: ChatMessage["parts"] = [
      { type: "thinking", text: "思考一" },
      { type: "text", text: '{"a": ' },
      { type: "thinking", text: "思考二" },
      { type: "text", text: "1}" },
    ];
    const interleaved = message({ id: "a1", role: "assistant", streaming: false, parts });
    render(<MessageItem t={t} message={interleaved} stream={STREAM_DEFAULTS} />);
    expect(screen.getAllByTitle("chat.thinking.label")).toHaveLength(1);
  });

  it("todo 显示关闭：todo 工具行隐藏（其余行保留，滤空段不渲染）；开启时显示", () => {
    const todoMessage = message({
      id: "a1",
      role: "assistant",
      streaming: false,
      parts: [
        { type: "toolCall", id: "c1", toolName: "TodoWrite", args: { todos: [{ content: "待办一", status: "in_progress" }] } },
        { type: "toolCall", id: "c2", toolName: "Read", args: { file_path: "src/a.ts" } },
      ],
    });
    render(<MessageItem t={t} message={todoMessage} stream={{ ...STREAM_DEFAULTS, showTodos: false }} />);
    expect(screen.queryByText("待办一")).toBeNull();
    expect(screen.getByText("a.ts")).toBeTruthy();
    cleanup();
    render(<MessageItem t={t} message={todoMessage} stream={STREAM_DEFAULTS} />);
    // 行标题与收起态清单各一处文本，均存在即说明 todo 行已渲染。
    expect(screen.getAllByText("待办一").length).toBeGreaterThan(0);
  });

  it("todo 显示关闭且段内仅剩 todo 行：工具段整体不渲染", () => {
    const onlyTodo = message({
      id: "a1",
      role: "assistant",
      streaming: false,
      parts: [
        { type: "toolCall", id: "c1", toolName: "TodoWrite", args: { todos: [{ content: "待办一", status: "pending" }] } },
      ],
    });
    const { container } = render(<MessageItem t={t} message={onlyTodo} stream={{ ...STREAM_DEFAULTS, showTodos: false }} />);
    expect(screen.queryByText("待办一")).toBeNull();
    expect(container.querySelector(".group\\/tool-row")).toBeNull();
  });

  it("分组开关经 stream prop 传到工具时间线：连续读取行聚合为 Explore 组", () => {
    const readMessage = message({
      id: "a1",
      role: "assistant",
      streaming: false,
      parts: [
        { type: "toolCall", id: "c1", toolName: "Read", args: { file_path: "src/a.ts" } },
        { type: "toolCall", id: "c2", toolName: "Read", args: { file_path: "src/b.ts" } },
      ],
    });
    render(<MessageItem t={t} message={readMessage} stream={STREAM_DEFAULTS} />);
    expect(screen.getByText("tool.group.explore")).toBeTruthy();
    cleanup();
    render(
      <MessageItem t={t} message={readMessage} stream={{ ...STREAM_DEFAULTS, grouping: { explore: false, terminal: true, changes: false } }} />,
    );
    expect(screen.queryByText("tool.group.explore")).toBeNull();
  });
});

const precheckCopy = {
  allowed: ["智能预审 · 自动允许", "Smart precheck · Auto-allowed"],
  cached: ["复用预审 · 自动允许", "Cached precheck · Auto-allowed"],
  denied: ["智能预审 · 自动拒绝", "Smart precheck · Auto-denied"],
  ask: ["智能预审 · 无判定", "Smart precheck · No verdict"],
  timeout: ["智能预审 · 超时回落", "Smart precheck · Timed out"],
  error: ["智能预审 · 失败回落", "Smart precheck · Failed"],
  reason: ["预审理由", "Precheck reason"],
  manualReason: ["转人工原因", "Reason for manual review"],
  yourDecision: ["你的决定", "Your decision"],
} as const;

describe("MessageItem G-09a 真实工具事件预审", () => {
  it("流式输出中的正文和思考可分隔工具调用与其回执，理由保留在各自的调用行", () => {
    const mixed = message({
      id: "assistant", role: "assistant", streaming: true,
      parts: [
        { type: "toolCall", id: "same", invocationId: "first", toolName: "Read", args: { path: "a.md" } },
        { type: "thinking", text: "in progress" },
        { type: "toolCall", id: "same", invocationId: "second", toolName: "Read", args: { path: "b.md" } },
        { type: "text", text: "reading" },
        { type: "toolResult", toolCallId: "same", invocationId: "second", isError: true, content: "denied",
          precheck: { decision: "deny", reason: "second denied" } },
        { type: "toolResult", toolCallId: "same", invocationId: "first", isError: false, content: "allowed",
          precheck: { decision: "allow", reason: "first allowed" } },
      ],
    });
    render(<MessageItem t={createT("en-US")} message={mixed} stream={STREAM_DEFAULTS} />);
    const rows = document.querySelectorAll(".group\\/tool-row");
    expect(rows).toHaveLength(2);
    expect(rows[0]).toHaveTextContent("first allowed");
    expect(rows[0]).not.toHaveTextContent("second denied");
    expect(rows[1]).toHaveTextContent("second denied");
    expect(rows[1]).not.toHaveTextContent("first allowed");
  });

  it.each(["zh-CN", "en-US"] as const)("%s 按 toolCallId 把自动允许理由放到对应工具行旁，不串用其他调用", (locale) => {
    const translate = createT(locale);
    const index = locale === "zh-CN" ? 0 : 1;
    const allowed = "只读读取当前会话状态文件，不会修改磁盘。";
    const other = "另一个调用的理由不应显示。";
    const precheckMessage = message({
      id: "a1",
      role: "assistant",
      streaming: false,
      parts: [
        { type: "toolCall", id: "call-read", toolName: "Read", args: { file_path: "src/webview/src/state/sessionStore.ts" } },
        { type: "toolResult", toolCallId: "call-read", content: "ok", isError: false, permissionSource: "projectAllow", precheck: { decision: "allow", reason: allowed } },
        { type: "toolCall", id: "call-edit", toolName: "Edit", args: { file_path: "src/webview/src/state/settings.ts" } },
        { type: "toolResult", toolCallId: "call-edit", content: "ok", isError: false, permissionSource: "savedAllow", precheck: { decision: "allow", reason: other, cached: true } },
      ],
    });
    render(<MessageItem t={translate} message={precheckMessage} stream={STREAM_DEFAULTS} />);
    expect(screen.getByText(precheckCopy.allowed[index])).toBeTruthy();
    expect(screen.getByText(precheckCopy.cached[index])).toBeTruthy();
    expect(screen.getAllByText(new RegExp(allowed))).toHaveLength(1);
    expect(screen.getAllByText(new RegExp(other))).toHaveLength(1);
    expect(screen.getAllByTestId("permission-receipt")).toHaveLength(2);
    const rows = document.querySelectorAll(".group\\/tool-row");
    expect(rows).toHaveLength(2);
    expect(rows[0]).toHaveTextContent(precheckCopy.allowed[index]);
    expect(rows[0]).toHaveTextContent(allowed);
    expect(rows[0]).not.toHaveTextContent(other);
    expect(rows[1]).toHaveTextContent(precheckCopy.cached[index]);
    expect(rows[1]).toHaveTextContent(other);
    expect(rows[1]).not.toHaveTextContent(allowed);
    expect(screen.queryByTestId("permission-precheck-human-decision")).toBeNull();
    expect(screen.queryByText(precheckCopy.yourDecision[index])).toBeNull();
  });

  it("缓存命中显示原理由与复用标记，不显示判定时间或参考过拒绝", () => {
    const reason = "修改设置文件属于本次任务范围，改动可逆。";
    const cachedMessage = message({
      id: "a1",
      role: "assistant",
      streaming: false,
      parts: [
        { type: "toolCall", id: "cached-call", toolName: "Edit", args: { file_path: "src/webview/src/state/settings.ts" } },
        { type: "toolResult", toolCallId: "cached-call", content: "ok", isError: false, permissionSource: "savedAllow", precheck: { decision: "allow", reason, cached: true } },
      ],
    });
    const view = render(<MessageItem t={createT("zh-CN")} message={cachedMessage} stream={STREAM_DEFAULTS} />);
    expect(screen.getByText("复用预审 · 自动允许")).toBeTruthy();
    expect(screen.getByText(new RegExp(reason))).toBeTruthy();
    expect(screen.getByText("已保存项目规则并允许本次调用")).toBeTruthy();
    expect(screen.getByTestId("permission-receipt")).toBeTruthy();
    expect(screen.queryByTestId("permission-precheck-human-decision")).toBeNull();
    expect(screen.queryByText("你的决定", { exact: true })).toBeNull();
    expect(view.container).not.toHaveTextContent(/判定时间|参考过拒绝|\d{4}-\d{2}-\d{2}/);
  });

  it("自动拒绝保留独立理由与不会执行说明，不显示人工决定控件", () => {
    const reason = "删除整个构建输出目录，不符合你本次只读取和修复登录逻辑的请求。";
    const deniedMessage = message({
      id: "a1",
      role: "assistant",
      streaming: false,
      parts: [
        { type: "toolCall", id: "denied-call", toolName: "Bash", args: { command: "rm -rf build/dist" } },
        { type: "toolResult", toolCallId: "denied-call", content: "Permission denied.", isError: true, permissionSource: "denied", precheck: { decision: "deny", reason } },
      ],
    });
    render(<MessageItem t={createT("zh-CN")} message={deniedMessage} stream={STREAM_DEFAULTS} />);
    expect(screen.getByText("智能预审 · 自动拒绝")).toBeTruthy();
    expect(screen.getByText(new RegExp(reason))).toBeTruthy();
    expect(screen.getByText("已自动拒绝，此调用不会执行")).toBeTruthy();
    expect(screen.queryByText("你的决定")).toBeNull();
    expect(screen.queryByRole("button", { name: "允许一次" })).toBeNull();
    expect(screen.queryByRole("button", { name: "会话内允许" })).toBeNull();
    expect(screen.queryByRole("button", { name: "拒绝" })).toBeNull();
  });

  it.each(["undecided", "timeout", "error"] as const)("%s 结果只展示预审理由和宿主回执，不伪造未提供的人工决定", (fallback) => {
    const translate = createT("zh-CN");
    const reason = fallback === "undecided" ? "无法确认写入范围。" : fallback === "timeout" ? "预审在 20 秒内没有返回结果。" : "当前模型服务没有返回可解析的响应。";
    const askMessage = message({
      id: "a1",
      role: "assistant",
      streaming: false,
      parts: [
        { type: "toolCall", id: `ask-${fallback}`, toolName: "Write", args: { file_path: "release-notes.md" } },
        { type: "toolResult", toolCallId: `ask-${fallback}`, content: "ok", isError: false, permissionSource: "allowOnce", precheck: { decision: "ask", fallback, reason } },
      ],
    });
    const view = render(<MessageItem t={translate} message={askMessage} stream={STREAM_DEFAULTS} />);
    expect(view.container).toHaveTextContent(fallback === "undecided" ? "智能预审 · 无判定" : fallback === "timeout" ? precheckCopy.timeout[0] : precheckCopy.error[0]);
    expect(view.container).toHaveTextContent(`${fallback === "undecided" ? "预审理由" : "转人工原因"} · ${reason}`);
    expect(view.container).toHaveTextContent("已允许本次调用");
    expect(screen.getAllByTestId("permission-precheck-human-decision")).toHaveLength(1);
    expect(screen.getByTestId("permission-precheck-human-decision")).toHaveTextContent("你的决定");
    expect(screen.getAllByText("你的决定", { exact: true })).toHaveLength(1);
    expect(view.container).not.toHaveTextContent(/raw-secret|credential|undefined/);
  });

  it("同请求的已决人工回执按调用 ID 关联，过期结果不借用其他调用的人工决定", () => {
    const messageWithReceipts = message({
      id: "a1",
      role: "assistant",
      streaming: false,
      parts: [
        { type: "toolCall", id: "first", toolName: "Read", args: { file_path: "docs/a.md" } },
        { type: "toolResult", toolCallId: "first", content: "denied", isError: true, permissionSource: "denied", precheck: { decision: "ask", fallback: "error", reason: "模型服务不可用。" } },
        { type: "toolCall", id: "second", toolName: "Read", args: { file_path: "docs/b.md" } },
        { type: "toolResult", toolCallId: "second", content: "ok", isError: false, permissionSource: "allowOnce", precheck: { decision: "ask", fallback: "undecided", reason: "无法确认范围。" } },
      ],
    });
    const view = render(<MessageItem t={createT("zh-CN")} message={messageWithReceipts} stream={STREAM_DEFAULTS} />);
    fireEvent.click(screen.getByTestId("tool-group-approval"));
    const rows = document.querySelectorAll(".group\\/tool-row");
    expect(rows[0]).toHaveTextContent("智能预审 · 失败回落");
    expect(rows[0]).toHaveTextContent("模型服务不可用。");
    expect(rows[0]).toHaveTextContent("已拒绝");
    expect(rows[0]).not.toHaveTextContent("已允许本次调用");
    expect(rows[1]).toHaveTextContent("智能预审 · 无判定");
    expect(rows[1]).toHaveTextContent("无法确认范围。");
    expect(rows[1]).toHaveTextContent("已允许本次调用");
    expect(rows[1]).not.toHaveTextContent("模型服务不可用。");
    expect(view.container.querySelectorAll("[data-testid='permission-precheck']")).toHaveLength(2);
    expect(view.container.querySelectorAll("[data-testid='permission-precheck-human-decision']")).toHaveLength(2);
    expect(view.container.querySelectorAll("[data-testid='permission-receipt']")).toHaveLength(2);
    for (const row of rows) {
      const precheck = row.querySelector("[data-testid='permission-precheck']");
      const decision = row.querySelector("[data-testid='permission-precheck-human-decision']");
      const receipt = row.querySelector("[data-testid='permission-receipt']");
      expect(precheck).toBeTruthy();
      expect(decision).toBeTruthy();
      expect(receipt).toBeTruthy();
      expect(precheck!.compareDocumentPosition(decision!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      expect(decision!.compareDocumentPosition(receipt!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    }
  });

  it("项目规则、会话授权和计划来源不冒充人工决定", () => {
    const sources = ["projectAllow", "projectDeny", "sessionGrant", "planApproved"] as const;
    for (const permissionSource of sources) {
      const matched = message({
        id: "a1",
        role: "assistant",
        streaming: false,
        parts: [
          { type: "toolCall", id: "matched", toolName: "Read", args: { file_path: "docs/guide.md" } },
          { type: "toolResult", toolCallId: "matched", content: "ok", isError: false, permissionSource, precheck: { decision: "ask", fallback: "error", reason: "预审失败。" } },
        ],
      });
      const view = render(<MessageItem t={createT("zh-CN")} message={matched} stream={STREAM_DEFAULTS} />);
      expect(view.container).toHaveTextContent("智能预审 · 失败回落");
      expect(view.container).toHaveTextContent("预审失败。");
      expect(screen.queryByTestId("permission-precheck-human-decision")).toBeNull();
      expect(screen.queryByText("你的决定", { exact: true })).toBeNull();
      view.unmount();
    }
  });

  it("过期或缺失的人工决定不显示，预审只保留实际提供的回落信息", () => {
    const expired = message({
      id: "a1",
      role: "assistant",
      streaming: false,
      parts: [
        { type: "toolCall", id: "expired", toolName: "Read", args: { file_path: "docs/guide.md" } },
        { type: "toolResult", toolCallId: "expired", content: "expired", isError: true, precheck: { decision: "ask", fallback: "error", reason: "预审失败。" } },
      ],
    });
    const view = render(<MessageItem t={createT("zh-CN")} message={expired} stream={STREAM_DEFAULTS} />);
    expect(view.container).toHaveTextContent("智能预审 · 失败回落");
    expect(view.container).toHaveTextContent("预审失败。");
    expect(view.container).not.toHaveTextContent("你的决定");
    expect(screen.queryByTestId("permission-precheck-human-decision")).toBeNull();
    expect(view.container).not.toHaveTextContent("已允许");
    expect(view.container).not.toHaveTextContent("已拒绝");
  });

  it("G04 旧轨迹没有 precheck 时只显示原回执，不新增预审或决定卡", () => {
    const legacy = message({
      id: "a1",
      role: "assistant",
      streaming: false,
      parts: [
        { type: "toolCall", id: "legacy", toolName: "Read", args: { file_path: "docs/guide.md" } },
        { type: "toolResult", toolCallId: "legacy", content: "ok", isError: false, permissionSource: "projectAllow" },
      ],
    });
    render(<MessageItem t={createT("zh-CN")} message={legacy} stream={STREAM_DEFAULTS} />);
    expect(screen.getByText("命中项目规则 · 允许")).toBeTruthy();
    expect(screen.queryByTestId("permission-precheck")).toBeNull();
    expect(screen.queryByTestId("permission-precheck-human-decision")).toBeNull();
    expect(screen.queryByText(/智能预审|复用预审|你的决定/)).toBeNull();
  });

  it("预审卡在收起和展开时保持独立，不成为工具行按钮且不重复", () => {
    const reason = "只读访问，不会修改文件。";
    const settled = message({
      id: "a1",
      role: "assistant",
      streaming: false,
      parts: [
        { type: "toolCall", id: "read", toolName: "Read", args: { file_path: "docs/guide.md" } },
        { type: "toolResult", toolCallId: "read", content: "file body", isError: false, permissionSource: "projectAllow", precheck: { decision: "allow", reason } },
      ],
    });
    const view = render(<MessageItem t={createT("zh-CN")} message={settled} stream={STREAM_DEFAULTS} />);
    const card = screen.getByTestId("permission-precheck");
    expect(card.closest("button")).toBeNull();
    expect(card.className).toContain("bg-(--color-raised)");
    expect(card.className).toContain("rounded-(--radius-pop)");
    expect(card.className).toContain("border-(--color-border)");
    expect(card.className).toContain("color-tool-ok");
    expect(screen.queryByTestId("permission-precheck-human-decision")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "展开预览" }));
    expect(screen.getAllByTestId("permission-precheck")).toHaveLength(1);
    expect(screen.getByTestId("permission-precheck").closest(".acc-panel")).toBeNull();
    expect(view.container.querySelectorAll(".group\\/tool-row")).toHaveLength(1);
  });
});

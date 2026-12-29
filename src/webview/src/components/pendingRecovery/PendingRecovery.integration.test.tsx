// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useRef } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  PendingInputView, PendingRecoveryCommand, PendingRecoveryList, PendingRecoveryResult,
} from "../../../../shared/pendingRecoveryIpc";
import { createT } from "../../lib/i18n";
import { PendingRecovery } from "./PendingRecovery";

const bridge = vi.hoisted(() => ({
  pendingRecoveryList: vi.fn<(id: string) => Promise<PendingRecoveryList>>(),
  pendingRecoveryCommand: vi.fn<(input: PendingRecoveryCommand) => Promise<PendingRecoveryResult>>(),
  onPendingRecoveryChanged: vi.fn<(fn: (id: string) => void) => () => void>(),
}));
vi.mock("../../lib/ipc", () => ({ hasBridge: () => true, api: bridge }));

const item: PendingInputView = {
  sessionId: "current", id: "q", version: "1", kind: "queue", createdAt: 1000, source: "main",
  workspaceRoot: "D:/sample", text: "Original input", attachments: [],
};
const follow: PendingInputView = { ...item, id: "s", kind: "steer", text: "Other message" };
const get = (key: string) => screen.getByTestId("pending-recovery-" + key);
const find = (key: string) => screen.findByTestId("pending-recovery-" + key);
const t = createT("zh-CN");
function Fixture() {
  const input = useRef<HTMLTextAreaElement>(null);
  return <>
    <button type="button">Elsewhere</button>
    <PendingRecovery t={t} sessionId="current" streaming={false} settings={null} input={input} />
    <textarea ref={input} defaultValue="draft" />
  </>;
}
function notify() {
  bridge.onPendingRecoveryChanged.mock.calls.at(-1)![0]("current");
}

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

describe("恢复面板与原会话状态端口", () => {
  it.each([true, false])("外部清空只在入口此前有焦点时回到输入框 %s", async (active) => {
    bridge.pendingRecoveryList.mockResolvedValueOnce({ ok: true, items: [item] }).mockResolvedValueOnce({ ok: true, items: [] });
    render(<Fixture />);
    const reminder = await find("reminder");
    const other = screen.getByRole("button", { name: "Elsewhere" });
    (active ? reminder : other).focus();
    await act(async () => notify());
    expect(reminder).not.toBeInTheDocument();
    expect(active ? screen.getByRole("textbox") : other).toHaveFocus();
  });

  it("点击查看重新核对已失效的附件条件，打开时不打断标题焦点", async () => {
    let resolve!: (list: PendingRecoveryList) => void;
    bridge.pendingRecoveryList.mockResolvedValueOnce({ ok: true, items: [{ ...item, reason: "missing" }] })
      .mockReturnValueOnce(new Promise((done) => { resolve = done; }));
    render(<Fixture />);
    fireEvent.click(await find("reminder"));
    const title = get("entry");
    expect(title).toHaveFocus();
    expect(get("discard")).toBeDisabled();
    expect(bridge.pendingRecoveryList).toHaveBeenCalledTimes(2);
    await act(async () => resolve({ ok: true, items: [item] }));
    expect(title).toHaveFocus();
    expect(get("send")).toBeEnabled();
    expect(bridge.pendingRecoveryCommand).not.toHaveBeenCalled();
  });

  it("先发布移除后的清单再收到回执，定位到下一项，最后一项处理后提示并归还草稿焦点", async () => {
    bridge.pendingRecoveryList.mockResolvedValue({ ok: true, items: [item, follow] });
    bridge.pendingRecoveryCommand.mockResolvedValueOnce({ ok: true, action: "sent" })
      .mockResolvedValueOnce({ ok: true, action: "discarded" });
    render(<Fixture />);
    const input = screen.getByRole("textbox");
    fireEvent.click(await find("reminder"));
    await waitFor(() => expect(get("send")).toBeEnabled());
    fireEvent.click(get("send"));
    expect(await screen.findByText("消息已发送。")).toBeVisible();
    expect(get("entry")).toHaveFocus();
    expect(get("detail")).toHaveTextContent(follow.text);
    fireEvent.click(get("discard"));
    fireEvent.click(get("confirm"));
    expect(await screen.findByText("已丢弃这条消息。")).toBeVisible();
    const feedback = get("feedback");
    expect(feedback).not.toHaveClass("fixed");
    expect(feedback).not.toHaveClass("pointer-events-none");
    expect(feedback.nextElementSibling).toBe(input);
    await waitFor(() => expect(input).toHaveFocus());
    expect(input).toHaveValue("draft");
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(bridge.pendingRecoveryCommand.mock.calls.map(([command]) => command)).toEqual([
      { sessionId: item.sessionId, version: item.version, id: item.id, action: "send" },
      { sessionId: follow.sessionId, version: follow.version, id: follow.id, action: "discard" },
    ]);
  });

  it("投递前失败后等待最新清单再允许重试，并把焦点还给发送按钮", async () => {
    let resolve!: (list: PendingRecoveryList) => void;
    bridge.pendingRecoveryList.mockResolvedValue({ ok: true, items: [item] });
    bridge.pendingRecoveryCommand.mockResolvedValueOnce({ ok: false, reason: "failed" });
    render(<Fixture />);
    fireEvent.click(await find("reminder"));
    await waitFor(() => expect(get("send")).toBeEnabled());
    bridge.pendingRecoveryList.mockReturnValueOnce(new Promise((done) => { resolve = done; }));
    fireEvent.click(get("send"));
    expect(await screen.findByRole("alert")).toHaveTextContent("消息尚未发送");
    expect(get("send")).toBeDisabled();
    expect(get("entry")).toHaveFocus();
    await act(async () => resolve({ ok: true, items: [item] }));
    expect(get("send")).toHaveFocus();
    expect(bridge.pendingRecoveryCommand).toHaveBeenCalledOnce();
  });

  it("首项即时完成后双击的第二击不得激活另一条发送，重复按键也不重复投递", async () => {
    bridge.pendingRecoveryList.mockResolvedValue({ ok: true, items: [item, { ...item, id: "second" }] });
    bridge.pendingRecoveryCommand.mockResolvedValue({ ok: true, action: "sent" });
    render(<Fixture />);
    fireEvent.click(await find("reminder"));
    await waitFor(() => expect(get("send")).toBeEnabled());
    await act(async () => { fireEvent.click(get("send"), { detail: 1 }); });
    expect(get("entry")).toHaveFocus();
    const send = get("send");
    fireEvent.click(send, { detail: 2 });
    expect(bridge.pendingRecoveryCommand).toHaveBeenCalledOnce();
    for (const key of ["Enter", " "]) {
      expect(fireEvent.keyDown(send, { key, repeat: true })).toBe(false);
      expect(fireEvent.keyDown(send, { key, repeat: false })).toBe(true);
    }
    await act(async () => { fireEvent.click(send, { detail: 0 }); });
    expect(bridge.pendingRecoveryCommand).toHaveBeenCalledTimes(2);
    expect(bridge.pendingRecoveryCommand).toHaveBeenLastCalledWith(expect.objectContaining({ id: "second" }));
  });

  it("双击丢弃的第二击与长按不能直接确认移除，新的单次激活仍然有效", async () => {
    bridge.pendingRecoveryList.mockResolvedValue({ ok: true, items: [item] });
    bridge.pendingRecoveryCommand.mockResolvedValue({ ok: true, action: "discarded" });
    render(<Fixture />);
    fireEvent.click(await find("reminder"));
    await waitFor(() => expect(get("discard")).toBeEnabled());
    fireEvent.click(get("discard"), { detail: 1 });
    const confirm = get("confirm");
    fireEvent.click(confirm, { detail: 2 });
    expect(bridge.pendingRecoveryCommand).not.toHaveBeenCalled();
    expect(fireEvent.keyDown(confirm, { key: "Enter", repeat: true })).toBe(false);
    expect(fireEvent.keyDown(confirm, { key: " ", repeat: true })).toBe(false);
    await act(async () => { fireEvent.click(confirm, { detail: 1 }); });
    expect(bridge.pendingRecoveryCommand).toHaveBeenCalledOnce();
  });

  it("确认丢弃最后一项时仅拦截原按键，窗口失焦后恢复输入卡原行为", async () => {
    bridge.pendingRecoveryList.mockResolvedValue({ ok: true, items: [item] });
    bridge.pendingRecoveryCommand.mockResolvedValue({ ok: true, action: "discarded" });
    render(<Fixture />);
    const input = screen.getByRole("textbox");
    fireEvent.click(await find("reminder"));
    await waitFor(() => expect(get("discard")).toBeEnabled());
    fireEvent.click(get("discard"));
    const confirm = get("confirm");
    confirm.focus();
    fireEvent.keyDown(confirm, { key: "Enter" });
    fireEvent.click(confirm, { detail: 0 });
    await waitFor(() => expect(input).toHaveFocus());
    expect(fireEvent.keyDown(input, { key: " ", repeat: true })).toBe(true);
    fireEvent.keyUp(input, { key: " " });
    expect(fireEvent.keyDown(input, { key: "Enter", repeat: true })).toBe(false);
    fireEvent.blur(window);
    expect(fireEvent.keyDown(input, { key: "Enter", repeat: true })).toBe(true);
  });

  it.each(["retry", "reminder"])("按住 Enter 激活 %s 后清单已空，回焦不延续按键到草稿", async (entry) => {
    bridge.pendingRecoveryList.mockResolvedValueOnce(entry === "retry"
      ? { ok: false, reason: "unavailable" } : { ok: true, items: [item] })
      .mockResolvedValueOnce({ ok: true, items: [] });
    render(<Fixture />);
    const input = screen.getByRole("textbox");
    const trigger = await find(entry);
    trigger.focus();
    fireEvent.keyDown(trigger, { key: "Enter" });
    fireEvent.click(trigger, { detail: 0 });
    await waitFor(() => expect(input).toHaveFocus());
    expect(fireEvent.keyDown(input, { key: "Enter", repeat: true })).toBe(false);
    fireEvent.keyUp(input, { key: "Enter" });
    expect(fireEvent.keyDown(input, { key: "Enter" })).toBe(true);
    expect(input).toHaveValue("draft");
    expect(bridge.pendingRecoveryCommand).not.toHaveBeenCalled();
  });
});


it.each(["confirm", "send", "retry", "close", "overlay"])("恢复控件 %s 消失时第二击不会穿透到下层操作，独立单击仍然有效", async (action) => {
  bridge.pendingRecoveryList.mockResolvedValue({ ok: true, items: [item] });
  if (action === "retry") {
    bridge.pendingRecoveryList.mockResolvedValueOnce({ ok: false, reason: "unavailable" })
      .mockResolvedValueOnce({ ok: true, items: [] });
  }
  bridge.pendingRecoveryCommand.mockResolvedValue({ ok: true, action: action === "send" ? "sent" : "discarded" });
  const view = render(<Fixture />);
  const underlying = screen.getByRole("button", { name: "Elsewhere" });
  const clicked = vi.fn();
  underlying.addEventListener("click", clicked);
  if (action !== "retry") {
    fireEvent.click(await find("reminder"));
    await waitFor(() => expect(get("send")).toBeEnabled());
    if (action === "confirm") fireEvent.click(get("discard"));
  }
  const control = await find(action);
  if (action === "overlay") {
    fireEvent.pointerDown(control);
    expect(control).toBeInTheDocument();
  }
  fireEvent.click(control, { detail: 1 });
  await waitFor(() => expect(control).not.toBeInTheDocument());
  expect(fireEvent.mouseDown(underlying, { detail: 2 })).toBe(false);
  fireEvent.mouseUp(underlying, { detail: 2 });
  fireEvent.click(underlying, { detail: 2 });
  expect(clicked).not.toHaveBeenCalled();
  fireEvent.mouseDown(underlying, { detail: 1 });
  fireEvent.click(underlying, { detail: 1 });
  fireEvent.click(underlying, { detail: 2 });
  expect(clicked).toHaveBeenCalledTimes(2);
  view.unmount();
});

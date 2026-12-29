// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { HarnessSettings } from "../../../shared/ipc";
import type { PendingInputView, PendingRecoveryResult } from "../../../shared/pendingRecoveryIpc";
import { createT } from "../lib/i18n";
import { ChatView } from "./ChatView";

const pending = vi.hoisted(() => vi.fn());
vi.mock("../state/usePendingRecovery", () => ({ usePendingRecovery: pending }));
beforeAll(() => {
  Element.prototype.scrollTo = () => {};
  Element.prototype.scrollIntoView = () => {};
});
afterEach(() => { cleanup(); pending.mockReset(); });

const record: PendingInputView = {
  sessionId: "s1", id: "q", version: "one", kind: "queue", createdAt: 1000, workspaceRoot: "",
  source: "main", text: "Previous message", attachments: [],
};
const chat = (extra: Partial<Parameters<typeof ChatView>[0]> = {}) => <ChatView
  sessionId="s1" t={createT("zh-CN")} messages={[]} streaming={false} question={null}
  settings={null} onSend={vi.fn()} onEditResend={vi.fn()} onStop={vi.fn()} onPatchSettings={vi.fn()}
  onPermissionRespond={vi.fn()} onQuestionRespond={vi.fn()} turnStartedAt={1} onOpenDockTab={vi.fn()}
  activity={{ todos: { done: 0, total: 0 }, runs: { running: 0, finished: 0, failed: 0, finishedThisTurn: false } }}
  runsDetail={{ running: [], finished: [] }} {...extra}
/>;
const composer = () => within(screen.getByTestId("chat-composer")).getByRole("textbox");
const control = (id: string) => screen.getByTestId("pending-recovery-" + id);
function setup(items: PendingInputView[]) {
  const state = { items, unavailable: false, loading: false, busyId: null, refresh: vi.fn(), run: vi.fn() };
  pending.mockReturnValue(state);
  return state;
}

describe("ChatView 原会话消息恢复入口", () => {
  it("没有记录、没有会话或仅有其他会话的记录时不占位；无项目的原会话可查看", () => {
    const state = setup([]);
    const view = render(chat());
    const input = composer();
    input.focus();
    expect(screen.queryByTestId("pending-recovery-reminder")).toBeNull();
    state.items = [record];
    view.rerender(chat());
    expect(input).toHaveFocus();
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(control("reminder")).toHaveTextContent("上次有 1 项未处理");
    expect(control("reminder").nextElementSibling?.contains(input)).toBe(true);
    expect(state.run).not.toHaveBeenCalled();
    view.rerender(chat({ sessionId: "s2" }));
    expect(screen.queryByTestId("pending-recovery-reminder")).toBeNull();
    view.rerender(chat({ sessionId: undefined }));
    expect(screen.queryByTestId("pending-recovery-reminder")).toBeNull();
  });

  it("仅发送用户核对的记录，清空后回到原输入框，保留草稿和中断继续入口", async () => {
    const state = setup([record]);
    const onSend = vi.fn();
    const renderChat = () => chat({
      onSend, messages: [{ id: "a", role: "assistant", createdAt: 1, parts: [{ type: "text", text: "Interrupted" }] }],
    });
    const view = render(renderChat());
    const input = composer();
    fireEvent.change(input, { target: { value: "Keep this draft" } });
    expect(screen.getByRole("button", { name: "继续" })).toBeVisible();
    fireEvent.click(control("reminder"));
    expect(screen.getByText(record.text)).toBeVisible();
    state.run.mockResolvedValueOnce({ ok: true, action: "sent" });
    await act(async () => { fireEvent.click(control("send")); });
    expect(state.run).toHaveBeenCalledExactlyOnceWith(record, "send");
    state.items = [];
    view.rerender(renderChat());
    await waitFor(() => expect(input).toHaveFocus());
    expect(input).toHaveValue("Keep this draft");
    expect(screen.getByText("消息已发送。")).toBeVisible();
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.queryByTestId("pending-recovery-reminder")).toBeNull();
    expect(screen.queryByText(record.text)).toBeNull();
    expect(onSend).not.toHaveBeenCalled();
  });

  it("损坏或仍在读取的历史不能投递；清单读取失败时独立重试不动草稿", () => {
    const state = setup([]);
    state.unavailable = true;
    const retry = vi.fn();
    const view = render(chat({ historyRecovery: { pending: false, retry } }));
    const input = composer();
    fireEvent.change(input, { target: { value: "draft" } });
    fireEvent.click(control("retry"));
    expect(state.refresh).toHaveBeenCalledOnce();
    expect(retry).not.toHaveBeenCalled();
    Object.assign(state, { unavailable: false, items: [record] });
    view.rerender(chat({ historyRecovery: { pending: false, retry } }));
    if (!screen.queryByRole("dialog")) fireEvent.click(control("reminder"));
    expect(screen.getByText(record.text)).toBeVisible();
    expect(screen.queryByTestId("pending-recovery-send")).toBeNull();
    view.rerender(chat({ historyLoading: true }));
    expect(screen.queryByTestId("pending-recovery-send")).toBeNull();
    expect(state.run).not.toHaveBeenCalled();
    expect(input).toHaveValue("draft");
  });

  it("投递期间切换会话撤下旧弹窗，迟到回执不能抢新会话焦点或写入旧提示", async () => {
    const state = setup([record]);
    let resolve!: (result: PendingRecoveryResult) => void;
    state.run.mockReturnValueOnce(new Promise((done) => { resolve = done; }));
    const view = render(chat());
    fireEvent.click(control("reminder"));
    fireEvent.click(control("send"));
    state.items = [{ ...record, sessionId: "s2", text: "Other" }];
    view.rerender(chat({ sessionId: "s2" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    control("reminder").focus();
    await act(async () => resolve({ ok: true, action: "sent" }));
    expect(control("reminder")).toHaveFocus();
    expect(screen.queryByText("消息已发送。")).toBeNull();
    expect(screen.queryByText(record.text)).toBeNull();
  });

  it("同名模型的服务或附件能力改变时更新读取标识，标识不含凭据", () => {
    setup([]);
    const config = (id: string, vision: boolean): HarnessSettings => ({
      activeProfileId: id, activeModel: "same", workspaceRoot: "", permissionMode: "ask",
      profiles: [{ id, name: id, kind: "openai", baseURL: "", apiKey: "private-fixture", enabled: true,
        models: [{ id: "same", source: "manual", vision }] }],
    });
    const key = () => pending.mock.calls.at(-1)?.[2] as string;
    const view = render(chat({ settings: config("first", true) }));
    const before = key();
    view.rerender(chat({ settings: config("other", true) }));
    const other = key();
    view.rerender(chat({ settings: config("other", false), streaming: true }));
    expect(pending).toHaveBeenLastCalledWith("s1", true, expect.any(String));
    expect(new Set([before, other, key()]).size).toBe(3);
    expect(key()).not.toContain("private-fixture");
  });

  it.each(["Enter", " "])("按住 %j 完成最后一项后，松键前不误发或修改刚回焦的草稿", async (key) => {
    const state = setup([record]);
    const onSend = vi.fn();
    const view = render(chat({ onSend }));
    const input = composer();
    fireEvent.change(input, { target: { value: "preserved" } });
    fireEvent.click(control("reminder"));
    state.run.mockResolvedValueOnce({ ok: true, action: "sent" });
    const send = control("send");
    send.focus();
    fireEvent.keyDown(send, { key, repeat: false });
    await act(async () => { fireEvent.click(send, { detail: 0 }); });
    state.items = [];
    view.rerender(chat({ onSend }));
    await waitFor(() => expect(input).toHaveFocus());
    expect(fireEvent.keyDown(input, { key, repeat: true })).toBe(false);
    expect(onSend).not.toHaveBeenCalled();
    expect(input).toHaveValue("preserved");
    fireEvent.keyUp(input, { key });
    if (key === "Enter") {
      fireEvent.keyDown(input, { key });
      expect(onSend).toHaveBeenCalledExactlyOnceWith("preserved", []);
    } else expect(fireEvent.keyDown(input, { key, repeat: true })).toBe(true);
  });
});

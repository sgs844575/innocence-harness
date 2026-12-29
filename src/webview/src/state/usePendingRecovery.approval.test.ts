// @vitest-environment jsdom
import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ApprovalCommand, ApprovalResult, PendingApprovalView } from "../../../shared/pendingApprovalIpc";
import type { PendingInputView, PendingRecoveryList } from "../../../shared/pendingRecoveryIpc";
import { usePendingRecovery } from "./usePendingRecovery";

const list = vi.fn<(sessionId: string) => Promise<PendingRecoveryList>>();
const submit = vi.fn<(command: ApprovalCommand) => Promise<ApprovalResult>>();
const ordinary = vi.fn();
const sendMessage = vi.fn();
const preview = {
  ok: true, action: "review", ticket: "token",
  changes: [
    { oldStart: 1, newStart: 1, before: "a\r\n", after: "b\n\n" },
    { oldStart: 8, newStart: 9, before: "", after: "last" },
  ],
} satisfies ApprovalResult;
const base = { id: "file", sessionId: "session", version: "one" };
const file: PendingApprovalView = {
  ...base, createdAt: 20, order: 2, kind: "approval", source: "main", tool: "Edit",
  path: "private/note", change: "edit", workspaceRoot: "private/root",
};
const input: PendingInputView = {
  sessionId: "session", id: "input", version: "v", kind: "queue", createdAt: 30, order: 3,
  workspaceRoot: "private/root", source: "main", text: "message", attachments: [],
};
const page = { sessionId: "session", streaming: false };
const mount = () => renderHook(({ sessionId, streaming }) => usePendingRecovery(sessionId, streaming, "model"), { initialProps: page });
const settle = () => act(async () => { await Promise.resolve(); });
const cancel = { ...base, action: "cancel", ticket: "token" };
const rows = (...approvals: PendingApprovalView[]): PendingRecoveryList => ({ ok: true, items: [input], approvals });

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((finish) => { resolve = finish; });
  return { promise, resolve };
}

beforeEach(() => {
  list.mockReset().mockResolvedValue(rows(file));
  ordinary.mockReset().mockResolvedValue({ ok: true, action: "sent" });
  submit.mockReset().mockImplementation(async ({ action }) => {
    if (action === "review") return structuredClone(preview);
    if (action === "cancel") return { ok: true, action: "cancelled" };
    if (action === "approve") return { ok: true, action: "applied" };
    if (action === "remove") return { ok: true, action: "removed" };
    return { ok: true, action: "denied" };
  });
  window.innocencecode = {
    pendingRecoveryList: list, pendingRecoveryCommand: ordinary, pendingApprovalCommand: submit, sendMessage,
  } as unknown as Window["innocencecode"];
});

afterEach(() => {
  cleanup();
  delete (window as { innocencecode?: unknown }).innocencecode;
  expect(sendMessage).not.toHaveBeenCalled();
});

describe("消息与审批共用原清单", () => {
  it("按接收顺序而非类型或时间排序，旧输入按时间穿插，不自动复核", async () => {
    const first = { ...input, id: "first", order: 1, createdAt: 12 };
    list.mockResolvedValueOnce({
      ok: true,
      items: [{ ...input, createdAt: 17 }, first, { ...input, id: "legacy", order: undefined, createdAt: 14 }],
      approvals: [file, { ...file, id: "other", sessionId: "foreign" }],
    });
    const { result } = mount();
    await settle();
    expect(result.current.items.map(({ id }) => id)).toEqual(["first", "legacy", "file", "input"]);
    expect(ordinary).not.toHaveBeenCalled();
    expect(submit).not.toHaveBeenCalled();
  });

  it("只接收最新清单中的真实类型、完整目标与适当动作", async () => {
    const limited: PendingApprovalView[] = [
      { ...file, id: "child", source: "subagent" }, { ...file, id: "unknown", reason: "uncertain" },
      { ...file, id: "read", tool: "Read" }, { ...file, id: "path", path: undefined },
      { ...file, id: "change", change: "replace" }, { ...file, id: "expired", reason: "expired" },
    ];
    list.mockResolvedValue(rows(file, ...limited));
    const { result } = mount();
    await settle();
    const { run, approval } = result.current;
    expect(await run(file, "send")).toBeUndefined();
    expect(await run({ ...input, ...base }, "discard")).toBeUndefined();
    expect(await approval!({ ...file, id: input.id, version: input.version }, "review")).toBeUndefined();
    for (const item of limited) {
      expect(await approval!({ ...item, reason: undefined, source: "main" }, "review")).toBeUndefined();
      expect(await approval!(item, "reject")).toBeUndefined();
    }
    expect(await approval!(file, "remove")).toBeUndefined();
    expect(await approval!({ ...file, version: "other" }, "review")).toBeUndefined();
    expect(await approval!({ ...file, sessionId: "other" }, "review")).toBeUndefined();
    expect(ordinary).not.toHaveBeenCalled();
    expect(submit).not.toHaveBeenCalled();
    await act(async () => { expect(await approval!(limited[1], "remove")).toEqual({ ok: true, action: "removed" }); });
    expect(submit).toHaveBeenCalledExactlyOnceWith({ ...base, id: "unknown", action: "remove" });
    expect(result.current.items.some(({ id }) => id === "unknown")).toBe(false);
  });

  it("拒绝原审批只发送引用，不会自动核对或误删消息", async () => {
    const { result } = mount();
    await settle();
    await act(async () => {
      expect(await result.current.approval!(file, "reject")).toEqual({ ok: true, action: "denied" });
    });
    expect(submit).toHaveBeenCalledExactlyOnceWith({ ...base, action: "reject" });
    expect(result.current.items).toEqual([input]);
    expect(await result.current.approval!(file, "reject")).toBeUndefined();
  });

  it("跨类型重复引用不能混用两个端口", async () => {
    list.mockResolvedValueOnce(rows({ ...file, id: input.id }));
    const { result } = mount();
    await settle();
    expect(result.current).toMatchObject({ unavailable: true, items: [] });
    expect(await result.current.run(input, "send")).toBeUndefined();
    expect(await result.current.approval!(file, "review")).toBeUndefined();
    expect(ordinary).not.toHaveBeenCalled();
    expect(submit).not.toHaveBeenCalled();
  });
});

describe("重核票据", () => {
  it.each(["approve", "deny", "cancel"] as const)("只能用该项新票据决定一次 %s", async (action) => {
    const other = { ...file, id: "another", order: 4 };
    list.mockResolvedValue(rows(file, other));
    const { result } = mount();
    await settle();
    const { approval, run } = result.current;
    expect(await approval!(file, action, "token")).toBeUndefined();
    expect(await approval!(file, "review", "token")).toBeUndefined();
    await act(async () => { expect(await approval!(file, "review")).toEqual(preview); });
    expect(submit).toHaveBeenCalledExactlyOnceWith({ ...base, action: "review" });
    expect(await run(input, "discard")).toBeUndefined();
    expect(await approval!(other, action, "token")).toBeUndefined();
    expect(await approval!(file, action, "wrong")).toBeUndefined();
    expect(await approval!(file, action)).toBeUndefined();
    expect(await approval!({ ...file, version: "new" }, action, "token")).toBeUndefined();
    expect(await approval!({ ...file, path: "another" }, action, "token")).toBeUndefined();
    expect(await approval!(file, "reject")).toBeUndefined();
    expect(await approval!(file, "review")).toBeUndefined();
    const done = action === "cancel" ? "cancelled" : action === "deny" ? "denied" : "applied";
    await act(async () => {
      expect(await approval!(file, action, "token")).toEqual({ ok: true, action: done });
    });
    expect(await approval!(file, action, "token")).toBeUndefined();
    expect(submit).toHaveBeenCalledTimes(2);
    expect(submit).toHaveBeenLastCalledWith({ ...base, action, ticket: "token" });
    expect(result.current.items.some(({ id }) => id === "file")).toBe(action === "cancel");
    expect(ordinary).not.toHaveBeenCalled();
  });

  it("共用整份清单锁，等待审批时不能发消息或重复操作，确认后只清理这一项", async () => {
    const pending = deferred<ApprovalResult>();
    const { result, unmount } = mount();
    await settle();
    const { approval, run } = result.current;
    await act(async () => { await approval!(file, "review"); });
    submit.mockReturnValueOnce(pending.promise);
    let operation!: Promise<ApprovalResult | undefined>;
    act(() => { operation = approval!(file, "approve", "token"); });
    expect(result.current.busyId).toBe("file");
    expect(await approval!(file, "approve", "token")).toBeUndefined();
    expect(await run(input, "send")).toBeUndefined();
    act(() => result.current.refresh());
    expect(list).toHaveBeenCalledOnce();
    await act(async () => {
      pending.resolve({ ok: true, action: "applied" });
      expect(await operation).toEqual({ ok: true, action: "applied" });
    });
    expect(result.current.items).toEqual([input]);
    expect(list).toHaveBeenCalledTimes(2);
    unmount();
    expect(submit).toHaveBeenCalledTimes(2);
  });

  it.each(["unmount", "switch", "pagehide"] as const)("离开页面 %s 立即撤回，重复清理不重复命令", async (mode) => {
    const { result, rerender, unmount } = mount();
    await settle();
    await act(async () => { await result.current.approval!(file, "review"); });
    const last = result.current;
    if (mode === "switch") rerender({ ...page, sessionId: "other" });
    if (mode === "pagehide") window.dispatchEvent(new Event("pagehide"));
    unmount();
    expect(submit).toHaveBeenCalledTimes(2);
    expect(submit).toHaveBeenLastCalledWith(cancel);
    expect(await last.approval!(file, "cancel", "token")).toBeUndefined();
  });

  it.each(["review", "approve"] as const)("离开再回来时废弃 %s，在途批准立即撤票，迟到预演只交回原窗口", async (action) => {
    const { result, rerender } = mount();
    await settle();
    const previous = result.current;
    const answer = deferred<ApprovalResult>();
    if (action === "approve") await act(async () => { await previous.approval!(file, "review"); });
    submit.mockReturnValueOnce(answer.promise);
    let pending!: Promise<ApprovalResult | undefined>;
    act(() => { pending = previous.approval!(file, action, action === "approve" ? "token" : undefined); });
    rerender({ ...page, sessionId: "other" });
    if (action === "approve") expect(submit).toHaveBeenLastCalledWith(cancel);
    const foreign = vi.fn();
    window.innocencecode.pendingApprovalCommand = foreign;
    rerender(page);
    await settle();
    await act(async () => {
      answer.resolve(action === "review" ? preview : { ok: true, action: "applied" });
      expect(await pending).toBeUndefined();
    });
    expect(submit).toHaveBeenLastCalledWith(cancel);
    expect(foreign).not.toHaveBeenCalled();
    expect(await previous.approval!(file, "approve", "token")).toBeUndefined();
    expect(result.current.items).toEqual([file, input]);
  });

  it("核对期间原会话进入忙碌后又恢复，先前票据仍须撤回", async () => {
    const { result, rerender } = mount();
    await settle();
    const response = deferred<ApprovalResult>();
    submit.mockReturnValueOnce(response.promise);
    let pending!: Promise<ApprovalResult | undefined>;
    act(() => { pending = result.current.approval!(file, "review"); });
    rerender({ ...page, streaming: true });
    rerender(page);
    await act(async () => {
      response.resolve(preview);
      expect((await pending)?.ok).toBe(false);
    });
    expect(submit).toHaveBeenLastCalledWith(cancel);
    expect(await result.current.approval!(file, "approve", "token")).toBeUndefined();
  });

  it.each(["deny", "reject"] as const)("离开不中途撤销明确的 %s 决定，也不向新页面报告旧结果", async (action) => {
    const { result, unmount } = mount();
    await settle();
    const { approval } = result.current;
    if (action === "deny") await act(async () => { await approval!(file, "review"); });
    const response = deferred<ApprovalResult>();
    submit.mockReturnValueOnce(response.promise);
    let pending!: Promise<ApprovalResult | undefined>;
    act(() => { pending = approval!(file, action, action === "deny" ? "token" : undefined); });
    unmount();
    response.resolve({ ok: true, action: "denied" });
    expect(await pending).toBeUndefined();
    expect(submit.mock.calls.map(([command]) => command.action)).toEqual(action === "deny" ? ["review", action] : [action]);
  });

  it.each(["version", "workspace", "path", "reason", "missing", "failure"] as const)(
    "回读发现目标变化 %s 即撤回旧票据，不得批准", async (reason) => {
      const { result } = mount();
      await settle();
      await act(async () => { await result.current.approval!(file, "review"); });
      const next = {
        ...file,
        ...(reason === "version" && { version: "new" }),
        ...(reason === "path" && { path: "else" }),
        ...(reason === "workspace" && { workspaceRoot: "moved" }),
        ...(reason === "reason" && { reason: "denied" as const }),
      };
      list.mockResolvedValueOnce(reason === "failure" ? { ok: false, reason: "unavailable" } :
        reason === "missing" ? rows() : rows(next));
      await act(async () => result.current.refresh());
      expect(submit).toHaveBeenLastCalledWith(cancel);
      expect(await result.current.approval!(file, "approve", "token")).toBeUndefined();
    },
  );

  it("回读尚未返回时仍能关闭单次确认，同一票据不能在新核对中重复出现", async () => {
    const later = deferred<PendingRecoveryList>();
    const { result } = mount();
    await settle();
    const { approval } = result.current;
    await act(async () => { await approval!(file, "review"); });
    list.mockReturnValueOnce(later.promise);
    act(() => result.current.refresh());
    expect(result.current.loading).toBe(true);
    expect(await approval!(file, "approve", "token")).toBeUndefined();
    await act(async () => { expect(await approval!(file, "cancel", "token")).toEqual({ ok: true, action: "cancelled" }); });
    await act(async () => later.resolve(rows()));
    expect(result.current.items).toEqual([file, input]);
    await act(async () => {
      expect((await approval!(file, "review"))?.ok).toBe(false);
    });
    expect(await approval!(file, "approve", "token")).toBeUndefined();
    submit.mockResolvedValueOnce({ ...preview, ticket: "fresh" });
    await act(async () => { expect(await approval!(file, "review")).toEqual({ ...preview, ticket: "fresh" }); });
  });
});

describe("审批失败关闭", () => {
  it.each(["empty", "invalid", "negative", "unchanged"] as const)("不完整的核对 %s 不展示并撤销票据", async (kind) => {
    const { result } = mount();
    await settle();
    const [change] = preview.changes;
    const changes = kind === "empty" ? [] : [
      kind === "invalid" ? { ...change, after: null } : kind === "negative" ? { ...change, oldStart: -1 } :
        { ...change, after: change.before },
    ];
    submit.mockResolvedValueOnce({ ...preview, changes } as ApprovalResult);
    await act(async () => {
      expect((await result.current.approval!(file, "review"))?.ok).toBe(false);
    });
    expect(submit).toHaveBeenLastCalledWith(cancel);
    expect(await result.current.approval!(file, "approve", "token")).toBeUndefined();
  });

  it("批准后丢失回执降为只读，不能靠旧列表重新发送，不泄露原始错误", async () => {
    const { result } = mount();
    await settle();
    const { approval } = result.current;
    await act(async () => { await approval!(file, "review"); });
    submit.mockRejectedValueOnce(new Error("private endpoint"));
    await act(async () => {
      expect(await approval!(file, "approve", "token")).toEqual({ ok: false, reason: "uncertain" });
    });
    expect(result.current.items[0].reason).toBe("uncertain");
    expect(await approval!(file, "review")).toBeUndefined();
    expect(await approval!(file, "approve", "token")).toBeUndefined();
    list.mockResolvedValueOnce(rows());
    await act(async () => result.current.refresh());
    expect(result.current.items).toEqual([input]);
    await act(async () => result.current.refresh());
    expect(result.current.items[0].reason).toBe("uncertain");
    expect(await approval!(file, "review")).toBeUndefined();
    expect(submit).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(result.current)).not.toContain("private endpoint");
  });

  it("批准后错误类别的成功回执不能作为已应用，移除失败不得解锁未知项目", async () => {
    const { result } = mount();
    await settle();
    const { approval } = result.current;
    await act(async () => { await approval!(file, "review"); });
    submit.mockResolvedValueOnce({ ok: true, action: "denied" });
    await act(async () => {
      expect(await approval!(file, "approve", "token")).toEqual({ ok: false, reason: "uncertain" });
    });
    const unknown = { ...file, reason: "uncertain" as const };
    expect(result.current.items).toEqual([unknown, input]);
    list.mockResolvedValueOnce({ ok: false, reason: "unavailable" });
    submit.mockResolvedValueOnce({ ok: false, reason: "failed" });
    await act(async () => { await approval!(unknown, "remove"); });
    expect(result.current).toMatchObject({ items: [unknown, input], unavailable: true });
    expect(await approval!(file, "review")).toBeUndefined();
  });

  it("丢失核对许可或回执后需重新获取票据，失败不清理其他项目", async () => {
    const { result } = mount();
    await settle();
    const { approval } = result.current;
    await act(async () => { await approval!(file, "review"); });
    submit.mockResolvedValueOnce({ ok: false, reason: "conflict" });
    list.mockResolvedValueOnce(rows({ ...file, reason: "conflict" }));
    await act(async () => {
      expect(await approval!(file, "approve", "token")).toEqual({ ok: false, reason: "conflict" });
    });
    expect(result.current.items[0]).toMatchObject({ ...file, reason: "conflict" });
    expect(await approval!(file, "approve", "token")).toBeUndefined();
    expect(await approval!(file, "review")).toBeUndefined();
    expect(result.current.items[1]).toEqual(input);
  });
});

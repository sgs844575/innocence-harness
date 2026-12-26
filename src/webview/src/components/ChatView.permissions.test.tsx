// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  ChatPermissionEvent,
  ChatQuestionResponse,
  PermissionChoice,
  PermissionResponseOptions,
} from "../../../shared/ipc";
import type { PermissionResult } from "../../../shared/permissionRulesIpc";
import { ChatView } from "./ChatView";

const permissionCard = vi.hoisted(() => vi.fn());
vi.mock("./PermissionCard", () => ({
  PermissionCard: (props: Record<string, unknown>) => {
    permissionCard(props);
    const request = props.request as ChatPermissionEvent;
    const onRespond = props.onRespond as (
      requestId: string,
      choice: PermissionChoice,
      options?: PermissionResponseOptions,
    ) => void | Promise<void | PermissionResult>;
    return (
      <section
        data-testid={`permission-${request.requestId}`}
        data-denial-open={String(props.denialOpen === true)}
        data-denial-controlled={String(props.denialOpen !== undefined)}
        aria-label={`request-${request.requestId}`}
      >
        <span>{request.toolName}:{request.requestId}</span>
        <textarea
          aria-label={`note-${request.requestId}`}
          value={(props.note as string | undefined) ?? ""}
          onChange={(event) => (props.onNoteChange as ((note: string) => void) | undefined)?.(event.target.value)}
        />
        <button
          type="button"
          onClick={() => {
            (props.onDenialOpenChange as ((open: boolean) => void) | undefined)?.(true);
            onRespond(request.requestId, "deny", { note: "固定拒绝附注" });
          }}
        >
          deny-{request.requestId}
        </button>
        <button type="button" onClick={() => onRespond(request.requestId, "allow", { save: { token: "preview-token" } })}>
          save-{request.requestId}
        </button>
      </section>
    );
  },
}));

beforeAll(() => {
  Element.prototype.scrollIntoView = () => {};
  Element.prototype.scrollTo = () => {};
});
beforeEach(() => permissionCard.mockClear());
afterEach(cleanup);

const t = (key: string) => key;
const request = (requestId: string, sessionId = "s1"): ChatPermissionEvent => ({
  sessionId,
  messageId: `m-${requestId}`,
  requestId,
  toolName: "Read",
  args: { path: "docs/guide.md" },
  resource: { kind: "path", action: "read", scope: "docs/guide.md" },
});
const emptyActivity = {
  todos: { done: 0, total: 0 },
  runs: { running: 0, finished: 0, failed: 0, finishedThisTurn: false },
};

function renderChat(extra: Partial<Parameters<typeof ChatView>[0]> = {}) {
  const onPermissionRespond = vi.fn();
  const onQuestionRespond = vi.fn((_id: string, _response: ChatQuestionResponse) => {});
  const rendered = render(
    <ChatView
      t={t}
      messages={[]}
      streaming={false}
      permission={null}
      question={null}
      settings={null}
      onPatchSettings={() => {}}
      onSend={() => {}}
      onEditResend={() => {}}
      onStop={() => {}}
      onPermissionRespond={onPermissionRespond}
      onQuestionRespond={onQuestionRespond}
      activity={emptyActivity}
      runsDetail={{ running: [], finished: [] }}
      turnStartedAt={1}
      onOpenDockTab={() => {}}
      {...extra}
    />,
  );
  return { ...rendered, onPermissionRespond, onQuestionRespond };
}

describe("ChatView G-04 审批集成", () => {
  it("多个请求同时显示，各自绑定 requestId、附注与拒绝编辑状态", () => {
    const onPermissionNote = vi.fn();
    const onPermissionDenialOpen = vi.fn();
    const { onPermissionRespond } = renderChat({
      pendingPermissions: [request("r1"), request("r2")],
      permissionNotes: { r1: "第一份草稿", r2: "第二份草稿" },
      permissionDenialOpen: { r2: true },
      onPermissionNote,
      onPermissionDenialOpen,
    });
    expect(screen.getByTestId("permission-r1")).toBeTruthy();
    expect(screen.getByTestId("permission-r2")).toBeTruthy();
    expect(screen.getByLabelText("note-r1")).toHaveValue("第一份草稿");
    expect(screen.getByLabelText("note-r2")).toHaveValue("第二份草稿");
    expect(screen.getByTestId("permission-r1")).toHaveAttribute("data-denial-open", "false");
    expect(screen.getByTestId("permission-r2")).toHaveAttribute("data-denial-open", "true");
    fireEvent.change(screen.getByLabelText("note-r2"), { target: { value: "新的原文" } });
    expect(onPermissionNote).toHaveBeenCalledWith("r2", "新的原文");
    fireEvent.click(screen.getByRole("button", { name: "deny-r2" }));
    expect(onPermissionRespond).toHaveBeenCalledWith("r2", "deny", { note: "固定拒绝附注" });
    fireEvent.click(screen.getByRole("button", { name: "save-r1" }));
    expect(onPermissionRespond).toHaveBeenCalledWith("r1", "allow", { save: { token: "preview-token" } });
  });

  it("仅提供旧 permission 时仍渲染一张卡，不要求新 props", () => {
    const { onPermissionRespond } = renderChat({ permission: request("legacy") });
    expect(screen.getByTestId("permission-legacy")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "deny-legacy" }));
    expect(onPermissionRespond).toHaveBeenCalledWith("legacy", "deny", { note: "固定拒绝附注" });
  });

  it("拒绝编辑状态只在同一请求仍待处理时恢复", () => {
    const { rerender, onPermissionRespond } = renderChat({
      pendingPermissions: [request("r1")],
      permissionNotes: { r1: "尚未发送" },
      permissionDenialOpen: { r1: true },
    });
    expect(screen.getByTestId("permission-r1")).toHaveAttribute("data-denial-open", "true");
    rerender(
      <ChatView
        t={t}
        messages={[]}
        streaming={false}
        permission={request("r2")}
        question={null}
        settings={null}
        onPatchSettings={() => {}}
        onSend={() => {}}
        onEditResend={() => {}}
        onStop={() => {}}
        onPermissionRespond={onPermissionRespond}
        onQuestionRespond={() => {}}
        activity={emptyActivity}
        runsDetail={{ running: [], finished: [] }}
        turnStartedAt={1}
        onOpenDockTab={() => {}}
        pendingPermissions={[request("r2")]}
        permissionNotes={{ r1: "尚未发送" }}
        permissionDenialOpen={{ r1: true }}
      />,
    );
    expect(screen.queryByTestId("permission-r1")).toBeNull();
    expect(screen.getByTestId("permission-r2")).toHaveAttribute("data-denial-open", "false");
    expect(screen.getByLabelText("note-r2")).toHaveValue("");
  });

  it("旧调用方没有草稿回调时仍可打开拒绝编辑并提交", () => {
    const { onPermissionRespond } = renderChat({ permission: request("legacy-editor") });
    fireEvent.click(screen.getByRole("button", { name: "deny-legacy-editor" }));
    expect(screen.getByTestId("permission-legacy-editor")).toBeTruthy();
    expect(screen.getByTestId("permission-legacy-editor")).toHaveAttribute("data-denial-controlled", "false");
    expect(onPermissionRespond).toHaveBeenCalledWith("legacy-editor", "deny", { note: "固定拒绝附注" });
  });

  it("多个高卡所在审批区独立滚动，输入卡保持在 dock 外", () => {
    renderChat({
      pendingPermissions: [request("tall-1"), request("tall-2"), request("tall-3")],
      messages: [{ id: "a1", role: "assistant", parts: [], createdAt: 1, streaming: false }],
    });
    const dock = screen.getByTestId("chat-approval-dock");
    expect(dock.className).toContain("overflow-y-auto");
    expect(dock.className).not.toContain("max-h-[40dvh]");
    expect(dock.className).toContain("min-h-0");
    expect(dock.className).toContain("shrink");
    expect(dock.className).not.toContain("flex-1");
    expect(dock).not.toContainElement(screen.getByTestId("chat-composer"));
    expect(screen.getByTestId("permission-tall-3")).toBeTruthy();
  });

  it("同一待处理请求重渲染不会重复触发拒绝编辑恢复", () => {
    const onPermissionDenialOpen = vi.fn();
    const { rerender } = renderChat({
      pendingPermissions: [request("r1"), request("r2")],
      permissionDenialOpen: { r1: true },
      onPermissionDenialOpen,
    });
    expect(screen.getByTestId("permission-r1")).toHaveAttribute("data-denial-open", "true");
    expect(screen.getByTestId("permission-r2")).toHaveAttribute("data-denial-open", "false");
    rerender(
      <ChatView
        t={t}
        messages={[]}
        streaming={false}
        question={null}
        settings={null}
        onPatchSettings={() => {}}
        onSend={() => {}}
        onEditResend={() => {}}
        onStop={() => {}}
        onPermissionRespond={() => {}}
        onQuestionRespond={() => {}}
        activity={emptyActivity}
        runsDetail={{ running: [], finished: [] }}
        turnStartedAt={1}
        onOpenDockTab={() => {}}
        pendingPermissions={[request("r1"), request("r2")]}
        permissionDenialOpen={{ r1: true }}
        onPermissionDenialOpen={onPermissionDenialOpen}
      />,
    );
    expect(onPermissionDenialOpen).not.toHaveBeenCalled();
  });

  it("有待处理请求时不显示继续按钮", () => {
    renderChat({
      pendingPermissions: [request("r1")],
      messages: [{ id: "a1", role: "assistant", parts: [], createdAt: 1, streaming: false }],
    });
    expect(screen.queryByRole("button", { name: "chat.continue" })).toBeNull();
  });
});

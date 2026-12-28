// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ChatPermissionEvent, InnocenceCodeApi } from "../../../shared/ipc";
import { AuxChatView } from "./AuxChatView";
import { PermissionRequestLifecycle } from "../state/permissionRequestLifecycle";

const permissionCard = vi.hoisted(() => vi.fn());
vi.mock("./PermissionCard", () => ({
  PermissionCard: (props: Record<string, unknown>) => {
    permissionCard(props);
    const request = props.request as ChatPermissionEvent;
    return (
      <section data-testid={`permission-${request.requestId}`}>
        <span>{request.toolName}:{request.requestId}</span>
        <textarea
          aria-label={`note-${request.requestId}`}
          value={(props.note as string | undefined) ?? ""}
          onChange={(event) => (props.onNoteChange as ((note: string) => void) | undefined)?.(event.target.value)}
        />
        <button type="button" onClick={() => (props.onRespond as (id: string, choice: string) => void)(request.requestId, "deny")}>
          deny-{request.requestId}
        </button>
      </section>
    );
  },
}));

const bridge = {
  listMessages: vi.fn(),
  listPendingQuestions: vi.fn(),
  queryContextUsage: vi.fn(),
  chatPendingPermissions: vi.fn(),
  sendMessage: vi.fn(),
  stopMessage: vi.fn(),
  respondChatPermission: vi.fn(),
  onChatDelta: vi.fn(),
  onChatThinking: vi.fn(),
  onChatTool: vi.fn(),
  onChatDone: vi.fn(),
  onChatError: vi.fn(),
  onChatContextUsage: vi.fn(),
  onChatPermission: vi.fn(),
  onChatQuestion: vi.fn(),
  onChatQuestionSettled: vi.fn(),
  onChatPermissionSettled: vi.fn(),
  listAgentModes: vi.fn(),
  onAgentModesChanged: vi.fn(),
  onPluginsChanged: vi.fn(),
  resendMessage: vi.fn(),
};

let owner: PermissionRequestLifecycle;
const request = (requestId: string): ChatPermissionEvent => ({
  sessionId: "aux-1",
  messageId: "m1",
  requestId,
  toolName: "Read",
  args: { path: "docs/guide.md" },
  resource: { kind: "path", action: "read", scope: "docs/guide.md" },
});

beforeEach(() => {
  vi.clearAllMocks();
  owner = new PermissionRequestLifecycle();
  bridge.listMessages.mockResolvedValue([]);
  bridge.listPendingQuestions.mockResolvedValue([]);
  bridge.queryContextUsage.mockResolvedValue(null);
  bridge.sendMessage.mockResolvedValue({ messageId: "m1" });
  bridge.resendMessage.mockResolvedValue({ messageId: "m2" });
  bridge.chatPendingPermissions.mockResolvedValue([request("aux-r1"), request("aux-r2")]);
  bridge.respondChatPermission.mockResolvedValue({ ok: true });
  for (const key of [
    "onChatDelta", "onChatThinking", "onChatTool", "onChatDone", "onChatError", "onChatContextUsage",
    "onChatPermission", "onChatQuestion", "onChatQuestionSettled", "onChatPermissionSettled",
  ] as const) bridge[key].mockReturnValue(() => {});
  bridge.listAgentModes.mockResolvedValue([]);
  bridge.onAgentModesChanged.mockReturnValue(() => {});
  bridge.onPluginsChanged.mockReturnValue(() => {});
  window.innocencecode = bridge as unknown as InnocenceCodeApi;
});

afterEach(() => {
  cleanup();
  delete (window as { innocencecode?: unknown }).innocencecode;
  owner.dispose();
  bridge.chatPendingPermissions = vi.fn();
});

describe("AuxChatView G-04 审批集成", () => {
  it("辅助会话也能重试，失败时保留草稿及已填审批内容", async () => {
    bridge.listMessages.mockRejectedValueOnce(new Error("private-marker"));
    render(<AuxChatView t={(key) => key} sessionId="aux-1" permissionLifecycle={owner} settings={null} onPatchSettings={() => {}} onError={() => {}} />);
    expect(await screen.findByRole("alert")).toHaveTextContent("chat.history.failed");
    const draft = screen.getByPlaceholderText("chat.placeholder.followUp");
    fireEvent.change(draft, { target: { value: "draft" } });
    fireEvent.keyDown(draft, { key: "Enter" });
    expect(bridge.sendMessage).not.toHaveBeenCalled();
    expect(draft).toHaveValue("draft");
    const note = screen.getByLabelText("note-aux-r1");
    fireEvent.change(note, { target: { value: "approval" } });
    fireEvent.click(screen.getByRole("button", { name: "chat.history.retry" }));
    await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
    expect(note).toHaveValue("approval");
    expect(draft).toHaveValue("draft");
    expect(draft).toHaveFocus();
    expect(screen.getByRole("button", { name: "chat.send" })).toBeEnabled();
  });

  it("辅助会话恢复并显示多个请求，保留各自附注与应答", async () => {
    const { unmount } = render(
      <AuxChatView t={(key) => key} sessionId="aux-1" permissionLifecycle={owner} settings={null} onPatchSettings={() => {}} onError={() => {}} />,
    );
    await waitFor(() => expect(screen.getByTestId("permission-aux-r1")).toBeTruthy());
    expect(screen.getByTestId("permission-aux-r2")).toBeTruthy();
    fireEvent.change(screen.getByLabelText("note-aux-r2"), { target: { value: "辅助会话草稿" } });
    expect(screen.getByLabelText("note-aux-r2")).toHaveValue("辅助会话草稿");
    fireEvent.click(screen.getByRole("button", { name: "deny-aux-r1" }));
    await waitFor(() => expect(bridge.respondChatPermission).toHaveBeenCalledWith("aux-r1", "deny", undefined));
    unmount();

    render(<AuxChatView t={(key) => key} sessionId="aux-1" permissionLifecycle={owner} settings={null} onPatchSettings={() => {}} onError={() => {}} />);
    await waitFor(() => expect(screen.getByTestId("permission-aux-r1")).toBeTruthy());
    expect(screen.getByLabelText("note-aux-r2")).toHaveValue("辅助会话草稿");
    expect(permissionCard.mock.calls.some(([props]) => props.request.requestId === "aux-r2")).toBe(true);
  });

  it("多个辅助会话审批卡在独立滚动区内，不挤占输入卡", async () => {
    render(
      <AuxChatView t={(key) => key} sessionId="aux-1" permissionLifecycle={owner} settings={null} onPatchSettings={() => {}} onError={() => {}} />,
    );
    await waitFor(() => expect(screen.getByTestId("permission-aux-r1")).toBeTruthy());
    const dock = screen.getByTestId("aux-chat-approval-dock");
    expect(dock.className).toContain("overflow-y-auto");
    expect(dock.className).not.toContain("max-h-[40dvh]");
    expect(dock.className).toContain("min-h-0");
    expect(dock.className).toContain("shrink");
    expect(dock.className).not.toContain("flex-1");
    expect(dock).not.toContainElement(screen.getByTestId("chat-composer"));
    expect(screen.getByTestId("permission-aux-r2")).toBeTruthy();
  });

  it("保存失败时保留辅助会话请求", async () => {
    bridge.respondChatPermission.mockResolvedValue({ ok: false, reasonCode: "writeFailed" });
    render(
      <AuxChatView t={(key) => key} sessionId="aux-1" permissionLifecycle={owner} settings={null} onPatchSettings={() => {}} onError={() => {}} />,
    );
    await waitFor(() => expect(screen.getByTestId("permission-aux-r1")).toBeTruthy());
    fireEvent.click(screen.getByRole("button", { name: "deny-aux-r1" }));
    await waitFor(() => expect(bridge.respondChatPermission).toHaveBeenCalledOnce());
    expect(screen.getByTestId("permission-aux-r1")).toBeTruthy();
    expect(screen.getByTestId("permission-aux-r2")).toBeTruthy();
  });
});

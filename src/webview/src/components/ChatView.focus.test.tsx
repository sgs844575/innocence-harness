// @vitest-environment jsdom
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ChatPermissionEvent } from "../../../shared/ipc";
import { PermissionRequestLifecycle } from "../state/permissionRequestLifecycle";
import { ChatView } from "./ChatView";

const t = (key: string) => key;
const request = (requestId: string): ChatPermissionEvent => ({
  sessionId: "s1",
  messageId: "m1",
  requestId,
  toolName: "Read",
  args: { path: "docs/guide.md" },
  resource: { kind: "path", action: "read", scope: "docs/guide.md" },
});

let owner: PermissionRequestLifecycle;

beforeEach(() => {
  owner = new PermissionRequestLifecycle();
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
    callback(0);
    return 0;
  });
  vi.stubGlobal("cancelAnimationFrame", () => {});
  Element.prototype.scrollTo = () => {};
  Element.prototype.scrollIntoView = () => {};
});

afterEach(() => {
  cleanup();
  owner.dispose();
  vi.unstubAllGlobals();
});

function renderChat(pendingPermissions: ChatPermissionEvent[], permissionDenialOpen: Record<string, boolean>) {
  return render(
    <ChatView
      t={t}
      messages={[]}
      streaming={false}
      pendingPermissions={pendingPermissions}
      permissionNotes={{ [pendingPermissions[0]!.requestId]: "恢复的草稿" }}
      permissionDenialOpen={permissionDenialOpen}
      onPermissionNote={() => {}}
      onPermissionDenialOpen={() => {}}
      question={null}
      settings={null}
      onPatchSettings={() => {}}
      onSend={() => {}}
      onEditResend={() => {}}
      onStop={() => {}}
      onPermissionRespond={() => {}}
      onQuestionRespond={() => {}}
      activity={{ todos: { done: 0, total: 0 }, runs: { running: 0, finished: 0, failed: 0, finishedThisTurn: false } }}
      runsDetail={{ running: [], finished: [] }}
      turnStartedAt={1}
      onOpenDockTab={() => {}}
    />,
  );
}

describe("ChatView 审批焦点恢复", () => {
  it("多个提示只把焦点恢复到仍有效的拒绝编辑区", async () => {
    owner.upsert("s1", request("r1"));
    owner.upsert("s1", request("r2"));
    owner.setNote("s1", "r1", "恢复的草稿");
    owner.setDenialOpen("s1", "r1", true);
    renderChat(owner.requests("s1"), owner.snapshot("s1").permissionDenialOpen);
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("textbox", { name: "permission.card.reasonLabel" })));
    expect(screen.getAllByRole("textbox", { name: "permission.card.reasonLabel" })).toHaveLength(1);
  });

  it("结算后重新渲染不把焦点抢回已失效请求", async () => {
    owner.upsert("s1", request("r1"));
    owner.upsert("s1", request("r2"));
    owner.setDenialOpen("s1", "r1", true);
    const view = renderChat(owner.requests("s1"), owner.snapshot("s1").permissionDenialOpen);
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("textbox", { name: "permission.card.reasonLabel" })));
    owner.settle("s1", "r1");
    view.rerender(
      <ChatView
        t={t}
        messages={[]}
        streaming={false}
        pendingPermissions={owner.requests("s1")}
        permissionNotes={owner.snapshot("s1").permissionNotes}
        permissionDenialOpen={owner.snapshot("s1").permissionDenialOpen}
        onPermissionNote={() => {}}
        onPermissionDenialOpen={() => {}}
        question={null}
        settings={null}
        onPatchSettings={() => {}}
        onSend={() => {}}
        onEditResend={() => {}}
        onStop={() => {}}
        onPermissionRespond={() => {}}
        onQuestionRespond={() => {}}
        activity={{ todos: { done: 0, total: 0 }, runs: { running: 0, finished: 0, failed: 0, finishedThisTurn: false } }}
        runsDetail={{ running: [], finished: [] }}
        turnStartedAt={1}
        onOpenDockTab={() => {}}
      />,
    );
    expect(screen.queryByRole("textbox", { name: "permission.card.reasonLabel" })).toBeNull();
  });
});

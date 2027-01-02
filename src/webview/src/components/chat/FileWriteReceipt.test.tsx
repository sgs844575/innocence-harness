// @vitest-environment jsdom
import type { ReactNode } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { FileWritesApi, WriteActor, WriteRecord, WriteSnapshot } from "../../../../shared/fileWrites";
import { createT } from "../../lib/i18n";
import { FileWriteProvider, FileWriteScope } from "../../state/fileWrites";
import type { SubagentRun } from "../../state/subagentRuns";
import { RunConversation } from "../dock/RunConversation";
import { ToolRow, ToolTimeline } from "./ToolRow";
import { buildToolRows, runToolsToTimelineRows, type ToolRowModel } from "./toolRows";

afterEach(cleanup);
const t = createT("en-US");
const grouping = { changes: true, explore: true, terminal: true };
const relative = "src/drafts.ts";
const busy = "File in use. No changes written. Wait before trying again.";
const changed = "File changed. No changes written. Read before revising.";
const actor: WriteActor = { sessionId: "chat-A83K", createdAt: 1, title: "Review", invocationId: "edit-U91D" };
const owner: WriteActor = {
  ...actor, parentInvocationId: "parent", childId: "child-7K2M", agentName: "Reviewer", invocationId: "write-A42E",
};
const blocked: WriteRecord = { relative, actor, owner, kind: "busy" };
const active: WriteRecord = { relative, actor: owner, kind: "writing" };
const file = (override: Partial<ToolRowModel> = {}): ToolRowModel => ({
  id: "same", toolName: "Edit", verbKey: "tool.verb.edit", title: "drafts.ts", filePath: "C:/private/" + relative,
  running: false, isError: true, resultText: busy, invocationId: actor.invocationId, rowKey: actor.invocationId,
  additions: 42, deletions: 21, diff: { added: "unsaved", removed: "private" }, ...override,
});

function mount(children: ReactNode, records: WriteRecord[]) {
  let update!: (snapshot: WriteSnapshot) => void;
  const client: FileWritesApi = {
    fileWrites: async () => ({ revision: 1, records }),
    onFileWrites(listener) { update = listener; return () => {}; },
    locateFileWrite: vi.fn(async (_id, call) => call === owner.invocationId ? owner : actor),
  };
  const onGo = vi.fn();
  render(<FileWriteProvider client={client} activeId={actor.sessionId} archived={{}} onGo={onGo} onUnavailable={vi.fn()}
    sessions={[{ id: actor.sessionId, createdAt: 1, updatedAt: 2, title: actor.title, messageCount: 1 }]}>
    <FileWriteScope sessionId={actor.sessionId}>{children}</FileWriteScope>
  </FileWriteProvider>);
  return { client, onGo, publish: (revision: number, rows: WriteRecord[]) => act(() => update({ revision, records: rows })) };
}

it("keeps the blocked operation attached to its exact writer after release and a new claim", async () => {
  const { publish } = mount(<ToolRow row={file()} t={t} onOpenFile={vi.fn()} />, [blocked, active]);
  const row = screen.getByTestId("tool-row");
  const button = await screen.findByRole("button", { name: "Find writer" });
  expect(button).toHaveAccessibleDescription(/Review #A83K.*Reviewer #7K2M.*#A42E/);
  expect(row).toHaveTextContent("File in use");
  expect(row).toHaveTextContent("Writing");
  expect(row).toHaveTextContent("Not written");
  expect(row).toHaveTextContent(relative);
  expect(row).toHaveTextContent("Wait for the current write to finish");
  expect(row.innerHTML).not.toMatch(/private|unsaved|\+42|−21/);
  expect(screen.queryByTestId("tool-row-file")).toBeNull();
  publish(3, [blocked, { ...active, actor: { ...owner, invocationId: "other", childId: "other-6P4N" } }]);
  publish(2, [active, blocked]);
  expect(row).toHaveTextContent("File released");
  expect(row).toHaveTextContent("Writer at the time");
  expect(row).toHaveTextContent("Reviewer #7K2M");
  expect(row).not.toHaveTextContent("#6P4N");
  expect(screen.queryByText("Writing")).toBeNull();
  button.focus();
  publish(4, [{ ...blocked, owner: undefined }]);
  expect(screen.queryByTestId("file-write-locate")).toBeNull();
  expect(row).toHaveTextContent("Writer unavailable");
  expect(row).toHaveTextContent("File was in use");
  expect(row).not.toHaveTextContent("File in use");
  expect(screen.getByTestId("tool-row-result")).toHaveFocus();
});

it("keeps historical failures separate from live ownership and rejects untrusted paths", () => {
  const view = render(<ToolRow t={t} row={file({ filePath: "./src/drafts.ts" })} />);
  expect(screen.getByText("File was in use")).toBeVisible();
  expect(screen.getByText("Historical result only.")).toBeVisible();
  expect(screen.getByTestId("file-write-conflict")).toHaveTextContent(relative);
  expect(screen.queryByText("Writing")).toBeNull();
  for (const filePath of ["../secret", "private?token=value", "C:/private/data", "//server/path"]) {
    view.rerender(<ToolRow t={t} row={file({ filePath, resultText: changed, permissionSource: "allowOnce",
      permissionTarget: "Edit · write · " + filePath })} onOpenFile={vi.fn()} />);
    const row = screen.getByTestId("tool-row");
    expect(row.innerHTML).not.toContain(filePath);
    expect(row).toHaveTextContent("Target unverified");
    expect(row).toHaveTextContent("File changed");
    expect(row).toHaveTextContent("This approval does not cover another edit.");
    expect(row).toContainElement(screen.getByTestId("permission-receipt"));
    expect(screen.queryByTestId("file-write-locate")).toBeNull();
  }
});

it("counts the attempt as a failure without adding planned lines and preserves approval and grouped keyboard navigation", () => {
  const first = file({ isError: false, invocationId: "first", rowKey: "first", additions: 8, deletions: 3, resultText: "ok" });
  const rejected = file({ filePath: relative, resultText: changed, permissionSource: "allowOnce" });
  render(<ToolTimeline t={createT("zh-CN")} grouping={grouping} rows={[first, rejected]} />);
  const group = screen.getByTestId("tool-group-toggle");
  expect(group).toHaveTextContent("+8");
  expect(group).toHaveTextContent("−3");
  expect(group).not.toHaveTextContent("+50");
  expect(screen.getByTestId("tool-group-failed")).toHaveTextContent("1 失败");
  fireEvent.click(screen.getByTestId("tool-group-failed"));
  const result = screen.getByTestId("tool-row-result");
  expect(result).toHaveFocus();
  expect(result).toHaveTextContent("本次未写入");
  expect(result).toHaveTextContent("文件已变化");
  expect(result).toHaveTextContent("重新读取文件");
  expect(result).not.toHaveTextContent("unsaved");
  expect(screen.getByTestId("permission-receipt")).toBeVisible();
  fireEvent.keyDown(result, { key: "Escape" });
  expect(screen.getAllByTestId("tool-row-toggle")[1]).toHaveFocus();
  fireEvent.keyDown(document.activeElement!, { key: "Escape" });
  expect(group).toHaveFocus();
  expect(group).toHaveAttribute("aria-expanded", "false");
});

it("opens the exact child write inside a collapsed group and offers a verified return", async () => {
  const run: SubagentRun = {
    parentSessionId: actor.sessionId, childId: owner.childId!, parentInvocationId: owner.parentInvocationId,
    status: "running", startedAt: 1, description: "check", text: "", entries: ["another", owner.invocationId].map(invocationId => ({
      kind: "tool", tool: { phase: "call", name: "Write", at: 1, invocationId, args: { path: relative, content: "secret" } },
    })),
  };
  const { onGo, client } = mount(<>
    <ToolRow row={file()} t={t} />
    <RunConversation run={run} t={t} grouping={grouping} onBack={vi.fn()} />
  </>, [blocked, active]);
  const child = within(screen.getByTestId("subagent-timeline"));
  expect(await child.findByTestId("tool-group-writing")).toHaveTextContent("Writing");
  expect(child.queryByTestId("file-write-active")).toBeNull();
  fireEvent.click(screen.getByTestId("file-write-locate"));
  const target = await child.findByTestId("file-write-active");
  expect(target).toHaveTextContent("Call #A42E");
  expect(target).toHaveTextContent(relative);
  expect(target).not.toHaveTextContent("secret");
  expect(target.closest('[data-testid="tool-row-result"]')).toHaveFocus();
  expect(client.locateFileWrite).toHaveBeenCalledWith(actor.sessionId, owner.invocationId);
  expect(onGo).toHaveBeenCalledWith(owner);
  fireEvent.click(screen.getByRole("button", { name: "Back to original" }));
  await waitFor(() => expect(onGo).toHaveBeenLastCalledWith(actor));
});

it("never treats unpaired writes, read-only tools, duplicate calls or generic errors as writing", async () => {
  const waiting = file({ isError: false, running: true, resultText: undefined, filePath: relative });
  const rows = buildToolRows([1, 2].map(n => ({
    type: "toolCall", id: String(n), invocationId: actor.invocationId, toolName: "Write", args: { path: relative },
  })), true);
  const { publish } = mount(<>
    <ToolTimeline t={t} rows={rows} />
    <ToolRow t={t} row={{ ...waiting, toolName: "Read", verbKey: "tool.verb.read" }} />
    <ToolRow t={t} row={{ ...waiting, invocationId: "not-approved" }} />
    <ToolRow t={t} row={file({ resultText: "Access denied", invocationId: "other" })} />
  </>, []);
  publish(2, [{ ...active, actor }]);
  expect(screen.queryByText("Writing")).toBeNull();
  expect(screen.queryByText("Not written")).toBeNull();
  expect(screen.getByText("Access denied")).toBeInTheDocument();
  expect(screen.queryByText("+42")).toBeNull();
});

it("removes proposed diffs and line counts from failed, waiting or canceled main and child rows", () => {
  const args = { path: relative, old_string: "before", new_string: "after" };
  const call = { type: "toolCall" as const, id: "x", toolName: "Edit", args };
  const child = { name: "Edit", at: 1, args };
  for (const row of [
    ...buildToolRows([call]),
    ...buildToolRows([call, { type: "toolResult", toolCallId: "x", content: changed, isError: true }]),
    ...runToolsToTimelineRows([{ ...child, result: busy, done: true, isError: true }]),
    ...runToolsToTimelineRows([{ ...child, result: "stopped", done: true, isError: true, outcome: "aborted" }]),
    ...runToolsToTimelineRows([{ ...child, done: false }]),
  ]) {
    expect(row.diff).toBeUndefined();
    expect(row.attemptedDiff).toBeUndefined();
    expect(row.additions).toBeUndefined();
    expect(row.deletions).toBeUndefined();
  }
});

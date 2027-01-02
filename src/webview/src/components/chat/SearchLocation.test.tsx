// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeAll, expect, it, vi } from "vitest";
import type { ChatMessage, HarnessSettings } from "../../../../shared/ipc";
import type { SearchHit } from "../../../../shared/sessionSearchIpc";
import type { SearchMatchNavigation } from "../../state/useSessionSearch";
import { createT } from "../../lib/i18n";
import { ChatView } from "../ChatView";
import { TitleBar } from "../TitleBar";

const t = createT("en-US");
const hit: SearchHit = { sessionId: "s", title: "reTRY before retry", source: "message", key: "r1", match: "retry",
  before: "before ", after: " is here", messageIndex: 0, partIndex: 0, offset: 0 };
const navigation = (selected: SearchHit): SearchMatchNavigation => ({
  hit: selected, index: 0, total: 12, hasMore: true, busy: false,
  previous: vi.fn(), next: vi.fn(), back: vi.fn(), end: vi.fn(),
});
const assistant: ChatMessage = { id: "a", createdAt: 5, role: "assistant", parts: [], completion: { finishReason: "stop", aborted: false } };
const settings: HarnessSettings = { profiles: [], activeProfileId: "", activeModel: "", workspaceRoot: "", permissionMode: "ask",
  groupTerminalCommands: true, aggregateResponse: true };
const chat = (messages: ChatMessage[], searchMatch?: SearchMatchNavigation) => (
  <ChatView t={t} messages={messages} searchMatch={searchMatch} sessionId="s" streaming={false} permission={null}
    question={null} settings={settings} onPatchSettings={vi.fn()} onSend={vi.fn()} onEditResend={vi.fn()} onStop={vi.fn()}
    onPermissionRespond={vi.fn()} onQuestionRespond={vi.fn()} activity={{ todos: { done: 0, total: 0 },
      runs: { running: 0, finished: 0, failed: 0, finishedThisTurn: false } }}
    runsDetail={{ running: [], finished: [] }} turnStartedAt={1} onOpenDockTab={vi.fn()} />
);
beforeAll(() => {
  Element.prototype.scrollIntoView = vi.fn();
  Element.prototype.scrollTo = vi.fn();
});
afterEach(cleanup);

it("locates the verified title occurrence and keeps the complete tooltip", () => {
  const title = hit.title;
  render(<TitleBar t={t} sidebarOpen landing={false} onToggleSidebar={vi.fn()} title={title}
    searchHit={{ ...hit, source: "title", offset: title.lastIndexOf("retry") }} />);
  expect(screen.getByTitle(title).querySelector("mark")).toHaveTextContent("retry");
  expect(document.activeElement?.closest("[title]")).toBe(screen.getByTitle(title));
});

it("lets the actual title menu consume Escape only while open", () => {
  const nav = navigation({ ...hit, source: "title", offset: hit.title.lastIndexOf("retry") });
  render(<><TitleBar t={t} sidebarOpen landing={false} onToggleSidebar={vi.fn()} title={hit.title}
    menuItems={[{ id: "sample", label: "Sample" }]} searchHit={nav.hit} />{chat([], nav)}</>);
  const menu = screen.getByTitle(t("titlebar.menu.open")).closest("details")!;
  const mark = screen.getByText("retry", { selector: "mark" });
  menu.open = true;
  fireEvent.keyDown(mark, { key: "Escape" });
  expect(nav.end).not.toHaveBeenCalled();
  menu.open = false;
  fireEvent.keyDown(mark, { key: "Escape" });
  expect(nav.end).toHaveBeenCalledOnce();
});

it("only marks the selected text part and source offset, with navigable search controls", () => {
  const user: ChatMessage = { id: "u", role: "user", createdAt: 3, parts: [{ type: "text", text: "retry " }, { type: "text", text: "retry retry" }] };
  const nav = navigation({ ...hit, partIndex: 1, offset: 6 });
  const view = render(chat([user], nav));
  const mark = screen.getByText("retry", { selector: "mark" });
  expect(mark.previousSibling?.textContent).toBe("retry retry ");
  expect(mark).toHaveFocus();
  expect(screen.getByText("1 / 12+")).toBeVisible();
  expect(screen.getByRole("button", { name: "Previous result" })).toBeDisabled();
  fireEvent.click(screen.getByRole("button", { name: "Next result" }));
  expect(nav.next).toHaveBeenCalledOnce();
  fireEvent.click(screen.getByRole("button", { name: "Back to search" }));
  expect(nav.back).toHaveBeenCalledOnce();
  fireEvent.keyDown(mark, { key: "Escape", isComposing: true });
  fireEvent.keyDown(mark, { key: "Escape", repeat: true });
  const dialog = document.createElement("div");
  dialog.setAttribute("role", "dialog");
  document.body.appendChild(dialog);
  fireEvent.keyDown(dialog, { key: "Escape" });
  dialog.remove();
  fireEvent.keyDown(screen.getByRole("textbox"), { key: "Escape" });
  expect(nav.end).not.toHaveBeenCalled();
  fireEvent.keyDown(mark, { key: "Escape" });
  expect(nav.end).toHaveBeenCalledOnce();
  view.rerender(chat([user], { ...nav, hit: { ...hit, sessionId: "other" } }));
  expect(view.container.querySelector("mark")).toBeNull();
  expect(screen.queryByText("1 / 12+")).toBeNull();
});

it("expands the exact result when output order differs from invocation order, then moves without reopening stale output", async () => {
  const message: ChatMessage = { ...assistant, parts: [
    { type: "toolCall", id: "reused", invocationId: "first", toolName: "Bash", args: { command: "pwd" } },
    { type: "toolCall", id: "reused", invocationId: "second", toolName: "Bash", args: { command: "pwd" } },
    { type: "toolResult", toolCallId: "reused", invocationId: "second", content: "retry retry", isError: false },
    { type: "toolResult", toolCallId: "reused", invocationId: "first", content: "retry first", isError: false },
    { type: "text", text: "Finished" },
  ] };
  const nav = navigation({ ...hit, source: "tool", partIndex: 2, offset: 6 });
  const view = render(chat([message], nav));
  expect(screen.getByTestId("tool-group-toggle")).toHaveAttribute("aria-expanded", "true");
  const mark = screen.getByText("retry", { selector: "mark" });
  expect(mark.closest("[data-invocation-id]")?.getAttribute("data-invocation-id")).toBe("second");
  expect(mark.previousSibling?.textContent).toBe("retry ");
  await waitFor(() => expect(mark).toHaveFocus());
  fireEvent.keyDown(mark, { key: "Escape" });
  expect(nav.end).toHaveBeenCalledOnce();
  view.rerender(chat([message], navigation({ ...nav.hit, key: "r2", partIndex: 3, offset: 0 })));
  expect(screen.getByTestId("tool-row-result").closest("[data-invocation-id]")).toHaveAttribute("data-invocation-id", "first");
  expect(view.container.querySelectorAll("mark")).toHaveLength(1);
});

it("locates text across a hidden reasoning part without highlighting the reasoning", () => {
  const message: ChatMessage = { ...assistant, parts: [
    { type: "text", text: "NET::" }, { type: "thinking", text: "hidden" }, { type: "text", text: "E-408" },
  ] };
  render(chat([message], navigation({ ...hit, partIndex: 0, offset: 0, match: "NET::E-408" })));
  expect(screen.getByText("NET::E-408", { selector: "mark" })).toHaveFocus();
});

it("opens the matching earlier message segment in a collapsed turn and preserves formatting", () => {
  const message: ChatMessage = { ...assistant, parts: [
    { type: "text", text: "retry " }, { type: "thinking", text: "retry" }, { type: "text", text: "**retry**" },
    { type: "toolCall", id: "one", toolName: "Bash", args: {} },
    { type: "toolResult", toolCallId: "one", content: "done", isError: false },
    { type: "text", text: "retry" },
  ] };
  const view = render(chat([message], navigation({ ...hit, key: "strong", partIndex: 0, offset: 8 })));
  expect(view.container.querySelectorAll("mark")).toHaveLength(1);
  expect(view.container.querySelector('[data-streamdown="strong"] mark')).toHaveTextContent("retry");
});

it("keeps long output excerpts bounded and only enables real result positions", async () => {
  const nav = { ...navigation({ ...hit, source: "tool", partIndex: 1, offset: 9500 }), hasMore: false, index: 1, total: 2 };
  const message: ChatMessage = { ...assistant, parts: [
    { type: "toolCall", id: "one", toolName: "Bash", args: { command: "pwd" } },
    { type: "toolResult", toolCallId: "one", content: "x".repeat(9500) + "retry", isError: false },
  ] };
  render(chat([message], nav));
  expect(await screen.findByText(/Only text near the match/)).toBeVisible();
  expect(screen.getByTestId("tool-row-result")).not.toHaveTextContent("x".repeat(400));
  expect(screen.getByRole("button", { name: "Next result" })).toBeDisabled();
  fireEvent.click(screen.getByRole("button", { name: "Previous result" }));
  expect(nav.previous).toHaveBeenCalledOnce();
});

it("shows an adjacent safe excerpt for unpaired tool results without guessing a command", () => {
  const message: ChatMessage = { ...assistant, parts: [{ type: "toolResult", toolCallId: "lost", content: "retry", isError: false }] };
  render(chat([message], navigation({ ...hit, source: "tool" })));
  expect(screen.getByText("retry", { selector: "mark" })).toHaveFocus();
  expect(screen.getByText(/Read-only excerpt/)).toBeVisible();
  expect(screen.queryByTestId("tool-row")).toBeNull();
});

it("ties an excerpt to the selected attachment, including only the verified page", () => {
  const part = (key: string) => ({ type: "attachment" as const, name: "guide.pdf",
    source: { key, mediaType: "application/pdf", byteLength: 7 }, representations: [] });
  const user: ChatMessage = { id: "u", role: "user", createdAt: 3, parts: [part("one"), part("two")] };
  const nav = navigation({ ...hit, source: "attachment", partIndex: 1, label: "guide.pdf", attachmentNo: 2, page: 7 });
  const view = render(chat([user], nav));
  expect(screen.getAllByText("guide.pdf")[1]?.closest("[data-search-attachment]")).toContainElement(screen.getByText("retry", { selector: "mark" }));
  expect(screen.getByText(/Read-only excerpt/)).toHaveTextContent(/7/);
  view.rerender(chat([user], navigation({ ...nav.hit, key: "first", partIndex: 0, attachmentNo: 1, page: undefined })));
  expect(screen.getByText(/Read-only excerpt/)).not.toHaveTextContent(/7/);
  expect(screen.getAllByText("guide.pdf")[0]?.closest("[data-search-attachment]")).toContainElement(screen.getByText("retry", { selector: "mark" }));
});

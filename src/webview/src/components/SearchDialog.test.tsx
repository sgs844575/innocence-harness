// @vitest-environment jsdom
import { useState } from "react";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { Session } from "../../../shared/ipc";
import type { SearchHit } from "../../../shared/sessionSearchIpc";
import { createT } from "../lib/i18n";
import { useSessionSearch, type SearchController } from "../state/useSessionSearch";
import { SearchDialog } from "./SearchDialog";

afterEach(cleanup);
const session = (id: string, updatedAt = 1): Session => ({
  id, title: "Review", createdAt: 1, updatedAt, messageCount: 1, workspaceRoot: "D:/projects/studio",
});
const sessions = [session("a-42aa"), session("b-42aa", 2)];
const hit = (index: number, patch: Partial<SearchHit> = {}): SearchHit => ({
  key: `match-${index}`, sessionId: sessions[0].id, title: "Review", project: "studio", source: "message",
  role: "user", offset: index, before: `Row ${index} · `, match: "ReTrY", after: " failed", ...patch,
});
function setup(patch: Partial<SearchController> = {}) {
  const search: SearchController = {
    query: "retry", selected: 0, filter: "all", hits: [hit(1), hit(2)], phase: "ready",
    hasMore: false, stale: false, partial: false, setQuery: vi.fn(), setFilter: vi.fn(), retry: vi.fn(),
    selectIndex: vi.fn(), choose: vi.fn(), more: vi.fn(), ...patch,
  };
  const props = { t: createT("en-US"), open: true, sessions, search, onSelect: vi.fn(), onClose: vi.fn() };
  const view = render(<SearchDialog {...props} />);
  return {
    ...props, input: screen.getByRole("combobox"),
    update: (values: Partial<SearchController>) => view.rerender(<SearchDialog {...props} search={{ ...search, ...values }} />),
  };
}

it("keeps the 12 most recent main chats and allows keyboard selection of the suggested actions", () => {
  const list = Array.from({ length: 15 }, (_, n) => session("session-" + n, n));
  const select = vi.fn(), create = vi.fn(), close = vi.fn();
  render(<SearchDialog t={createT("zh-CN")} open sessions={[...list, { ...session("aux", 99), aux: true }]}
    commands={[{ id: "new-task", label: "新建任务", onSelect: create, kbd: "Ctrl+N" }]}
    onSelect={select} onClose={close} />);
  const input = screen.getByRole("textbox");
  expect(screen.getAllByRole("option")).toHaveLength(13);
  fireEvent.keyDown(input, { key: "Enter" });
  expect(select).toHaveBeenCalledWith("session-14");
  fireEvent.keyDown(input, { key: "ArrowUp" });
  fireEvent.keyDown(input, { key: "Enter" });
  expect(create).toHaveBeenCalledOnce();
  expect(close).toHaveBeenCalledTimes(2);
  fireEvent.change(input, { target: { value: "unmatched" } });
  expect(screen.getByText("无匹配结果")).toBeInTheDocument();
});

it("retains source, position and the selected occurrence without matching the excerpt again", () => {
  const { input, search, onSelect } = setup({ hits: [
    hit(0, { source: "title", title: "Retry", before: "", after: "" }),
    hit(1, { role: "assistant", before: "retry " }),
    hit(2, { source: "tool", label: "Check", run: 2, matchNo: 3 }),
    hit(3, { source: "attachment", sessionId: sessions[1].id, attachmentNo: 2, label: "same.pdf", page: 7 }),
    hit(4, { source: "attachment", label: "same.pdf" }),
  ] });
  expect(input).toHaveFocus();
  expect(input).toHaveAttribute("maxlength", "512");
  const rows = screen.getAllByRole("option");
  expect(rows).toHaveLength(5);
  expect(input).toHaveAttribute("aria-activedescendant", rows[0].id);
  for (const row of rows) {
    expect(row.querySelectorAll("mark")).toHaveLength(1);
    expect(row.querySelector("mark")).toHaveTextContent("ReTrY");
  }
  expect(rows[0]).toHaveTextContent("a-42aa");
  expect(rows[1]).toHaveTextContent("Message · Assistant");
  expect(rows[2]).toHaveTextContent("Tool result · Run 2 · Match 3");
  expect(rows[3]).toHaveTextContent("b-42aa");
  expect(rows[3]).toHaveTextContent("Attachment · File 2 · Page 7");
  expect(rows[4]).not.toHaveTextContent("Page");
  fireEvent.keyDown(input, { key: "PageDown" });
  expect(search.selectIndex).toHaveBeenCalledWith(4);
  fireEvent.click(rows[2]);
  fireEvent.click(rows[2], { detail: 2 });
  expect(search.choose).toHaveBeenCalledExactlyOnceWith(2);
  expect(onSelect).not.toHaveBeenCalled();
});

it("keeps provisional input and candidate confirmation out of searches and keyboard navigation", () => {
  const { input, search, onClose } = setup();
  fireEvent.compositionStart(input);
  fireEvent.change(input, { target: { value: "chong" } });
  for (const key of ["ArrowDown", "Enter", "Escape"]) fireEvent.keyDown(input, { key });
  expect(search.setQuery).not.toHaveBeenCalled();
  fireEvent.compositionEnd(input, { target: { value: "重试" } });
  expect(search.setQuery).toHaveBeenCalledExactlyOnceWith("重试");
  fireEvent.keyDown(input, { key: "Enter", keyCode: 229 });
  fireEvent.keyDown(input, { key: "Enter", repeat: true });
  fireEvent.keyDown(input, { key: "Escape", isComposing: true });
  expect(search.selectIndex).not.toHaveBeenCalled();
  expect(search.choose).not.toHaveBeenCalled();
  expect(onClose).not.toHaveBeenCalled();
  fireEvent.keyDown(input, { key: "Enter" });
  expect(search.choose).toHaveBeenCalledWith(0);
});

it("supports radio navigation, clears the query and closes coverage before the search itself", () => {
  const { input, search, onClose } = setup();
  const all = screen.getByRole("radio", { name: "All" });
  fireEvent.keyDown(all, { key: "End" });
  expect(search.setFilter).toHaveBeenCalledWith("attachment");
  expect(screen.getByRole("radio", { name: "Attachment" })).toHaveFocus();
  fireEvent.keyDown(all, { key: "ArrowRight" });
  expect(search.setFilter).toHaveBeenLastCalledWith("title");
  fireEvent.click(screen.getByRole("button", { name: "Local · Main chats" }));
  expect(screen.getByText("What’s searched")).toBeInTheDocument();
  fireEvent.keyDown(input, { key: "Escape" });
  expect(screen.queryByText("What’s searched")).toBeNull();
  expect(onClose).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Clear search" }));
  expect(search.setQuery).toHaveBeenCalledWith("");
  expect(input).toHaveFocus();
  fireEvent.keyDown(input, { key: "Escape" });
  expect(onClose).toHaveBeenCalledOnce();
});

it("traps tab focus in both directions and numbers repeated hits within the same source only", () => {
  const { input } = setup({ hits: [
    hit(1, { messageIndex: 0, matchNo: 1 }),
    hit(2, { messageIndex: 1, matchNo: 1 }),
    hit(3, { messageIndex: 1, matchNo: 2 }),
  ] });
  const rows = screen.getAllByRole("option");
  expect(rows[0]).not.toHaveTextContent("Match 1");
  expect(rows[1]).toHaveTextContent("Match 1");
  expect(rows[2]).toHaveTextContent("Match 2");
  const last = screen.getByRole("button", { name: "Local · Main chats" });
  fireEvent.keyDown(input, { key: "Tab", shiftKey: true });
  expect(last).toHaveFocus();
  fireEvent.keyDown(last, { key: "Tab" });
  expect(input).toHaveFocus();
});

it("keeps partial and stale results usable and distinguishes loading, failure and empty results", () => {
  const { update, search } = setup({ partial: true, stale: true });
  expect(screen.getByText(/original changed.*incomplete/)).toBeInTheDocument();
  expect(screen.getAllByRole("option")).toHaveLength(2);
  fireEvent.click(screen.getByText("Retry"));
  expect(search.retry).toHaveBeenCalledOnce();
  const empty = { partial: false, stale: false, hits: [] };
  update({ ...empty, phase: "preparing" });
  expect(screen.getByText("Preparing the local index…")).toBeInTheDocument();
  update({ ...empty, phase: "searching" });
  expect(screen.getByRole("listbox")).toHaveAttribute("aria-busy", "true");
  expect(screen.getByText("Searching local chats…")).toBeInTheDocument();
  update({ ...empty, phase: "error" });
  expect(screen.getByRole("alert")).toHaveTextContent("Couldn’t load search results");
  update({ ...empty, filter: "attachment" });
  expect(screen.getByText("No matches")).toBeInTheDocument();
  expect(screen.getByText(/Images and scans/)).toBeInTheDocument();
  fireEvent.click(screen.getByText("Search all sources"));
  expect(search.setFilter).toHaveBeenCalledWith("all");
  update({ phase: "verifying", partial: false, stale: false });
  fireEvent.click(screen.getAllByRole("option")[0]);
  expect(search.choose).not.toHaveBeenCalled();
  expect(screen.getByText("Checking the original…")).toBeInTheDocument();
});

it("loads another page once, then focuses the first new result", () => {
  const { input, search, update } = setup({ selected: 1, hasMore: true });
  expect(screen.getByText("2 shown")).toBeInTheDocument();
  fireEvent.keyDown(input, { key: "ArrowDown" });
  fireEvent.click(screen.getByRole("button", { name: "Load more" }));
  expect(search.more).toHaveBeenCalledOnce();
  update({ phase: "loadingMore" });
  expect(screen.getByText("Loading…")).toHaveAttribute("aria-disabled", "true");
  update({ hits: [...search.hits, hit(3)], hasMore: false });
  expect(search.selectIndex).toHaveBeenCalledWith(2);
  expect(screen.getByText("3 results")).toBeInTheDocument();
  expect(input).toHaveFocus();
});

it("restores focus on cancel and preserves query, selection and scroll when returning from a verified hit", async () => {
  const client = {
    cancelSessionSearch: vi.fn().mockResolvedValue(undefined),
    searchSessions: vi.fn().mockResolvedValue({ hits: [hit(1), hit(2)], partial: false }),
    verifySearchHit: vi.fn(async (_query: string, result: SearchHit) => result),
  };
  function Host() {
    const [activeId, setActiveId] = useState<string | null>(null);
    const search = useSessionSearch({ sessions, client, archived: {}, activeId, onSelect: setActiveId });
    return <>
      <button onClick={search.show}>Open</button>
      {search.match && <button onClick={search.match.back}>Back</button>}
      <SearchDialog t={createT("en-US")} open={search.open} sessions={search.sessions}
        commands={[{ id: "settings", label: "Retry settings", onSelect: vi.fn() }]}
        search={search.controller} onSelect={setActiveId} onClose={search.close} />
    </>;
  }
  render(<Host />);
  const opener = screen.getByText("Open");
  opener.focus();
  fireEvent.click(opener);
  fireEvent.keyDown(screen.getByRole("combobox"), { key: "Escape" });
  await waitFor(() => expect(opener).toHaveFocus());
  fireEvent.click(opener);
  const input = screen.getByRole("combobox");
  fireEvent.change(input, { target: { value: "  " } });
  expect(client.searchSessions).not.toHaveBeenCalled();
  fireEvent.change(input, { target: { value: "retry" } });
  await screen.findByText("2 results");
  expect(screen.getAllByRole("option")).toHaveLength(3);
  fireEvent.keyDown(input, { key: "ArrowDown" });
  screen.getByTestId("search-results").scrollTop = 123;
  fireEvent.keyDown(input, { key: "Enter" });
  fireEvent.click(await screen.findByText("Back"));
  expect(screen.getByRole("combobox")).toHaveValue("retry");
  expect(screen.getByTestId("search-results").scrollTop).toBe(123);
  expect(screen.getAllByRole("option")[2]).toHaveAttribute("aria-selected", "true");
  expect(client.verifySearchHit).toHaveBeenCalledExactlyOnceWith("retry", hit(2));
});

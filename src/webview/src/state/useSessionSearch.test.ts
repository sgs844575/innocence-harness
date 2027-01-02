// @vitest-environment jsdom
import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { SearchHit, SearchPage, SessionSearchApi } from "../../../shared/sessionSearchIpc";
import { useSessionSearch } from "./useSessionSearch";

const hit: SearchHit = {
  key: "hit", title: "same", sessionId: "a", source: "message", messageIndex: 0,
  partIndex: 0, offset: 1, before: "a", match: "田", after: "b",
};
const sessions = ["a", "b", "aux"].map((id) => ({
  id, title: "same", createdAt: 1, updatedAt: 2, messageCount: 1, aux: id === "aux",
}));
const setup = () => {
  const find = vi.fn<SessionSearchApi["searchSessions"]>(async () => ({ hits: [hit], partial: false }));
  const verify = vi.fn<SessionSearchApi["verifySearchHit"]>(async (_query, target) => target);
  const client = { searchSessions: find, verifySearchHit: verify, cancelSessionSearch: vi.fn(async () => undefined) };
  const onSelect = vi.fn();
  const hook = renderHook((archived: Record<string, boolean>) =>
    useSessionSearch({ client, sessions, archived, activeId: "a", onSelect }),
  { initialProps: { b: true } as Record<string, boolean> });
  const controller = () => hook.result.current.controller!;
  act(() => hook.result.current.show());
  const query = async (value: string) => {
    act(() => controller().setQuery(value));
    await act(() => vi.advanceTimersByTimeAsync(200));
  };
  return { ...hook, client, find, verify, onSelect, controller, query };
};
beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { cleanup(); vi.useRealTimers(); });

it("limits recent sessions to the main unarchived list without scanning blank input", async () => {
  const { result, query, find } = setup();
  expect(result.current.sessions.map((s) => s.id)).toEqual(["a"]);
  await query("  ");
  expect(find).not.toHaveBeenCalled();
});

it("never displays a late response over a new query or after closing", async () => {
  const { result, controller, query, find, client } = setup();
  let finish!: (page: SearchPage) => void;
  find.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
  await query("old");
  await query("田");
  await act(async () => finish({ hits: [], partial: true }));
  expect(controller().hits).toEqual([hit]);
  expect(controller().partial).toBe(false);
  expect(client.cancelSessionSearch).toHaveBeenCalledOnce();
  find.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
  await query("old");
  act(() => result.current.close());
  await act(async () => finish({ hits: [hit], partial: true }));
  expect(result.current.open).toBe(false);
  expect(controller().hits).toEqual([]);
});

it("checks the exact result, fetches beyond the last loaded item and restores the source filter", async () => {
  const { result, controller, find, verify, onSelect } = setup();
  const second = { ...hit, key: "second", messageIndex: 1 };
  find.mockResolvedValueOnce({ hits: [hit], partial: true, cursor: "p2" }).mockResolvedValueOnce({ hits: [second], partial: false });
  act(() => { controller().setQuery("田"); controller().setFilter("message"); });
  await act(() => vi.advanceTimersByTimeAsync(200));
  await act(async () => controller().choose(0));
  expect(result.current.match?.hit).toEqual(hit);
  await act(async () => result.current.match!.next());
  expect(find).toHaveBeenLastCalledWith({ query: "田", filter: "message", cursor: "p2" });
  expect(verify).toHaveBeenLastCalledWith("田", second);
  expect(onSelect).toHaveBeenLastCalledWith("a");
  expect(result.current.match?.index).toBe(1);
  act(() => result.current.match!.back());
  expect(result.current.open).toBe(true);
  expect(controller()).toMatchObject({ query: "田", filter: "message", selected: 1, partial: true });
});

it("refreshes an expired result and does not open another session with the same title", async () => {
  const { query, controller, verify, onSelect, find } = setup();
  verify.mockResolvedValueOnce(null);
  await query("田");
  find.mockResolvedValueOnce({ hits: [], partial: false });
  await act(async () => controller().choose(0));
  await act(() => vi.advanceTimersByTimeAsync(200));
  expect(controller()).toMatchObject({ stale: true, hits: [] });
  expect(onSelect).not.toHaveBeenCalled();
});

it("invalidates a pending selection on archive", async () => {
  const { query, controller, verify, onSelect, rerender } = setup();
  let finish!: (value: SearchHit) => void;
  verify.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
  await query("田");
  act(() => controller().choose(0));
  rerender({ a: true, b: true });
  await act(async () => finish(hit));
  expect(onSelect).not.toHaveBeenCalled();
  expect(controller().hits).toEqual([]);
});

it("refreshes changed visibility when returning from a located result", async () => {
  const { result, controller, query, find, rerender } = setup();
  await query("田");
  await act(async () => controller().choose(0));
  rerender({});
  expect(find).toHaveBeenCalledOnce();
  act(() => result.current.match!.back());
  await act(() => vi.advanceTimersByTimeAsync(200));
  expect(find).toHaveBeenCalledTimes(2);
});

it("rechecks a changing history once and retains explicit retry on repeated invalidation", async () => {
  const { query, controller, find } = setup();
  find.mockResolvedValue({ stale: true, partial: false, hits: [] });
  await query("田");
  await act(() => vi.advanceTimersByTimeAsync(1200));
  expect(find).toHaveBeenCalledTimes(2);
  expect(controller().phase).toBe("error");
  find.mockResolvedValue({ hits: [hit], partial: false });
  act(() => controller().retry());
  await act(() => vi.advanceTimersByTimeAsync(200));
  expect(controller().hits).toEqual([hit]);
});

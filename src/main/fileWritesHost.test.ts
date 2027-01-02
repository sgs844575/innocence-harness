import path from "node:path";
import { expect, it, vi } from "vitest";
import type { ExecutionScope } from "@innocenceharness/harness-tools";
import type { ChatMessage, LiveSubagent, SubagentHistoryEntry } from "../shared/ipc";
import { createFileWriteHost } from "./fileWritesHost";

const root = path.resolve("workspace");
const relative = "src/team 目录/item.ts";
const identity = { sessionId: "first", routeId: "main" };
const peer = { sessionId: "second", routeId: "main" };
const first = { ...identity, invocationId: "write", toolName: "Write" };
const second = { ...peer, invocationId: "edit", toolName: "Edit" };
function message(scope: ExecutionScope): ChatMessage {
  return { id: "answer", role: "assistant", createdAt: 1, parts: [
    { type: "toolCall", id: "reused", toolName: scope.toolName, invocationId: scope.invocationId, args: { content: "private" } },
  ] };
}
function live(parentInvocationId = "parent", childId = "child"): LiveSubagent {
  return { parentSessionId: first.sessionId, childId, parentInvocationId, displayName: "Reviewer", status: "running",
    startedAt: 3, description: "never display this prompt", canCancel: true };
}

function setup() {
  const a = { id: "first", title: "Review", createdAt: 10, messages: [message(first)] };
  const b = { id: "second", title: "Review", createdAt: 20, messages: [message(second)] };
  const sessions = new Map([[a.id, a], [b.id, b]]);
  const archived = new Set<string>();
  const runs: LiveSubagent[] = [];
  const history: SubagentHistoryEntry[] = [];
  const changed = vi.fn();
  const workspace = vi.fn(() => root);
  const canNavigate = vi.fn(() => true);
  const host = createFileWriteHost({
    session: (id) => sessions.get(id), archived: (id) => archived.has(id),
    runs: () => runs, history: () => history, changed, workspace, canNavigate,
  });
  return { host, a, b, sessions, archived, runs, history, changed, workspace, canNavigate,
    fromA: host.bind(identity, root), fromB: host.bind(peer, root) };
}

it("only an actual writing event is active, and a delayed release cannot affect the next writer", () => {
  const { host, fromA, fromB, changed } = setup();
  expect(host.snapshot()).toEqual({ revision: 0, records: [] });
  fromA({ kind: "writing", scope: first, relative });
  fromB({ kind: "busy", scope: second, owner: first, relative });
  const original = host.snapshot();
  expect(original.records).toHaveLength(2);
  const blocked = original.records.find((record) => record.kind === "busy")!;
  expect(blocked).toMatchObject({ relative, actor: { sessionId: "second", invocationId: "edit", title: "Review" },
    owner: { sessionId: "first", createdAt: 10, title: "Review", invocationId: "write" } });
  fromA({ kind: "released", scope: { ...first }, relative });
  expect(host.snapshot()).toEqual(original);
  fromA({ kind: "released", scope: first, relative });
  expect(host.snapshot().records).toEqual([blocked]);
  const takeover = { ...second, invocationId: "later" };
  fromB({ kind: "writing", scope: takeover, relative });
  fromA({ kind: "released", scope: first, relative });
  expect(host.snapshot().records.find((r) => r.kind === "writing")?.actor.invocationId).toBe("later");
  expect(changed).toHaveBeenCalledTimes(4);
  expect(host.locate("first", "write")).toEqual(blocked.owner);
  expect(host.locate("second", "edit")).toEqual(blocked.actor);
  expect(host.locate("second", "write")).toBeNull();
  blocked.owner!.title = "forged";
  expect(host.locate("first", "write")?.title).toBe("Review");
});

it("only the original session, workspace and exact surviving call are navigable", () => {
  const { host, a, archived, fromA, fromB, workspace } = setup();
  fromA({ kind: "writing", scope: first, relative });
  fromB({ kind: "busy", scope: second, owner: first, relative });
  archived.add("first");
  expect(host.locate("first", "write")).toBeNull();
  expect(host.snapshot().records.find((row) => row.kind === "busy")?.owner).toBeUndefined();
  archived.clear();
  a.messages.push(message(first));
  expect(host.locate("first", "write")).toBeNull();
  a.messages = [];
  expect(host.locate("first", "write")).toBeNull();
  a.messages = [message(first)];
  workspace.mockReturnValue(path.resolve("other"));
  expect(host.locate("first", "write")).toBeNull();
  workspace.mockReturnValue(root);
  expect(host.locate("first", "write")).toMatchObject({ sessionId: "first" });
  a.createdAt++;
  expect(host.locate("first", "write")).toBeNull();
  fromA({ kind: "changed", scope: first, relative });
  expect(host.snapshot().records.some((row) => row.actor.sessionId === "first")).toBe(false);
});

it("matches a child by exact parent session and invocation, and rechecks history after release", () => {
  const { host, runs, history, fromA, fromB } = setup();
  const child = { ...first, parentInvocationId: "parent" };
  runs.push(live("another", "same-name"), { ...live(), parentSessionId: "second" }, live());
  fromA({ kind: "writing", scope: child, relative });
  fromB({ kind: "busy", scope: second, owner: child, relative });
  expect(host.locate("first", "write")).toMatchObject({ childId: "child", parentInvocationId: "parent", agentName: "Reviewer" });
  expect(JSON.stringify(host.snapshot())).not.toContain("never display this prompt");
  runs.length = 0;
  expect(host.snapshot().records.some((r) => r.kind === "writing")).toBe(true);
  fromA({ kind: "released", scope: child, relative });
  expect(host.locate("first", "write")).toBeNull();
  history.push({ at: 500, event: { ...live(), tool: { phase: "call", invocationId: "write", name: "Write" } } });
  expect(host.locate("first", "write")?.childId).toBe("child");
  runs.push(live("new-parent", "child"));
  expect(host.locate("first", "write")).toBeNull();
});

it("never attributes an ambiguous parent to a same-name child or a same-shaped scope", () => {
  const { host, runs, fromA, fromB } = setup();
  const child = { ...first, parentInvocationId: "parent" };
  runs.push(live(), live("parent", "other"));
  fromA({ kind: "writing", scope: child, relative });
  fromB({ kind: "busy", scope: second, owner: child, relative });
  expect(host.locate("first", "write")).toBeNull();
  expect(host.snapshot().records.find((row) => row.kind === "busy")?.owner).toBeUndefined();
  fromB({ kind: "busy", scope: { ...second, invocationId: "again" }, owner: { ...child }, relative });
  expect(host.snapshot().records.at(-1)?.owner).toBeUndefined();
});

it("requires the exact task identity and will not point to a different current route", () => {
  const { host, fromA, canNavigate } = setup();
  const task = { ...identity, taskId: "job", routeId: "branch" };
  const scope = { ...first, ...task };
  fromA({ kind: "writing", scope, relative });
  const accept = host.bind(task, root);
  accept({ kind: "writing", scope: first, relative });
  expect(host.snapshot().records).toEqual([]);
  accept({ kind: "writing", scope, relative });
  expect(host.locate("first", "write")).toMatchObject(task);
  canNavigate.mockReturnValue(false);
  expect(host.locate("first", "write")).toBeNull();
});

it("limits receipts, strips unrelated data, and discards stale evidence on session deletion or shutdown", () => {
  const { host, fromA, fromB, changed, a } = setup();
  a.title = "Bearer private";
  for (const name of ["", "/path", "../file", "C:\\path", "dir/../item", "token=private"]) {
    fromA({ kind: "writing", scope: { ...first }, relative: name });
  }
  expect(host.snapshot().records).toEqual([]);
  const secret = { ...first, args: { content: "private" } };
  fromA({ kind: "writing", scope: secret, relative });
  for (let i = 0; i < 200; i++) fromB({ kind: "busy", scope: { ...second, invocationId: "i" + i }, relative, owner: secret });
  const snap = host.snapshot();
  expect(snap.records).toHaveLength(129);
  expect(JSON.stringify(snap)).not.toContain("private");
  expect(JSON.stringify(snap)).not.toContain(JSON.stringify(root).slice(1, -1));
  host.forget("first");
  expect(host.snapshot().records.every(row => row.kind === "busy" && !row.owner)).toBe(true);
  host.forget("second");
  expect(host.snapshot().records).toEqual([]);
  host.dispose();
  changed.mockClear();
  fromA({ kind: "changed", scope: first, relative });
  expect(changed).not.toHaveBeenCalled();
  expect(host.snapshot().records).toEqual([]);
});

it("keeps one navigable identity when the original writer detects a change after another call was blocked", () => {
  const { host, fromA, fromB } = setup();
  fromA({ kind: "writing", scope: first, relative });
  fromB({ kind: "busy", scope: second, owner: first, relative });
  fromA({ kind: "released", scope: first, relative });
  fromA({ kind: "changed", scope: first, relative });
  expect(host.snapshot().records).toMatchObject([
    { kind: "busy", owner: { invocationId: "write" } }, { kind: "changed", actor: { invocationId: "write" } },
  ]);
  expect(host.locate("first", "write")).toMatchObject({ createdAt: 10, invocationId: "write" });
});

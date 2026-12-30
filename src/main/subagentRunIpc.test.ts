import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { WebContents } from "electron";
import { IPC, type LiveSubagent, type SubagentHistoryEntry } from "../shared/ipc";
import { createSession, initSessionStore, sessionSubagentHistoryFile } from "./sessions";
import { appendSubagentHistoryEvent } from "./subagentHistoryStore";
import { registerSubagentRunIpc } from "./subagentRunIpc";

const handlers = vi.hoisted(() => new Map<string, (...args: unknown[]) => unknown>());
vi.mock("electron", () => ({ ipcMain: { handle: (name: string, handler: (...args: unknown[]) => unknown) => {
  handlers.set(name, handler);
} } }));

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "subagent-ipc-"));
  initSessionStore(dir);
});
afterEach(() => {
  handlers.clear();
  rmSync(dir, { recursive: true, force: true });
});

function setup() {
  const sender = { isDestroyed: () => false, mainFrame: {} } as WebContents;
  const invoke = (channel: string, ...args: unknown[]) =>
    handlers.get(channel)!({ sender, senderFrame: sender.mainFrame }, ...args);
  const main = createSession({ title: "same" }).id;
  const aux = createSession({ title: "same", aux: true }).id;
  const entry = (parentSessionId: string): LiveSubagent => ({
    parentSessionId, childId: "same", parentInvocationId: "next", status: "running",
    displayName: "Named", description: "", startedAt: 1, canCancel: true,
  });
  const live = [entry(main), entry(aux), entry("deleted")];
  const stop = vi.fn(() => true);
  registerSubagentRunIpc(() => sender, () => live, stop);
  return { main, aux, invoke, live, stop };
}

it("只对本会话当前调用的最后一条事件标记存活，旧档、其他会话和旧调用均不能借用", () => {
  const { main, aux, invoke, live } = setup();
  const file = sessionSubagentHistoryFile(main);
  const initial = { parentSessionId: main, childId: "same", description: "", parentInvocationId: "first" };
  appendSubagentHistoryEvent(file, { ...initial, status: "started", prompt: "private", displayName: "Named" }, 10);
  appendSubagentHistoryEvent(file, { ...initial, status: "completed" }, 20);
  appendSubagentHistoryEvent(file, { ...initial, status: "running", resumed: true, parentInvocationId: "next" }, 30);
  appendSubagentHistoryEvent(file, { ...initial, status: "running", phase: "running", parentInvocationId: "next" }, 40);
  appendSubagentHistoryEvent(file, { ...initial, status: "completed" }, 50);
  appendSubagentHistoryEvent(file, { ...initial, status: "started", parentSessionId: aux, prompt: "other" }, 60);
  const history = () => invoke(IPC.subagentHistory, main) as SubagentHistoryEntry[];
  expect(history().map(entry => entry.at)).toEqual([10, 20, 30, 40, 50]);
  expect(history().filter(row => row.live)).toMatchObject([{ at: 40, live: true, canCancel: true }]);
  expect(invoke(IPC.subagentHistory, aux)).toEqual([]);
  expect(invoke(IPC.subagentLive)).toEqual(live.slice(0, 2));
  live[0]!.canCancel = false;
  expect(history().filter(row => row.live)).toMatchObject([{ at: 40, canCancel: false }]);
  live.shift();
  expect(history().some(row => row.live || row.canCancel)).toBe(false);
});

it("控制只接受完整父会话、运行与执行编号，子框架不能读取或停止", () => {
  const { main, aux, invoke, stop } = setup();
  const cancel = (...args: unknown[]) => invoke(IPC.subagentCancel, ...args);
  expect(cancel(main, "same")).toBe(false);
  expect(cancel(main, "same", "")).toBe(false);
  expect(cancel(main, "same", " next")).toBe(false);
  expect(cancel("deleted", "same", "next")).toBe(false);
  expect(stop).not.toHaveBeenCalled();
  expect(cancel(aux, "same", "next")).toBe(true);
  expect(stop).toHaveBeenCalledExactlyOnceWith(aux, "same", "next");
  for (const channel of [IPC.subagentLive, IPC.subagentHistory, IPC.subagentCancel]) {
    expect(() => handlers.get(channel)!({ sender: {}, senderFrame: {} }, main, "same", "next")).toThrow();
  }
});

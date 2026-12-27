import { beforeEach, describe, expect, it, vi } from "vitest";
import type { InnocenceCodeApi } from "../shared/ipc";

const bridge = vi.hoisted(() => ({ exposeInMainWorld: vi.fn(), invoke: vi.fn() }));
vi.mock("electron", () => ({ contextBridge: bridge, ipcRenderer: { invoke: bridge.invoke } }));
import "./index";

const api: InnocenceCodeApi = bridge.exposeInMainWorld.mock.calls.find(([name]) => name === "innocencecode")![1];

describe("session fork preload bridge", () => {
  beforeEach(() => {
    bridge.invoke.mockReset();
  });

  it("forwards the cut unchanged and does not request a worktree", async () => {
    const options = { upToMessageId: "user-1", worktree: false };
    const fork = { id: "fork-1" };
    bridge.invoke.mockResolvedValueOnce(fork);

    await expect(api.forkSession("parent-1", options)).resolves.toEqual(fork);
    expect(bridge.invoke.mock.calls).toEqual([["session:fork", "parent-1", options]]);
  });

  it("keeps omitted options omitted for a whole-history fork", async () => {
    bridge.invoke.mockResolvedValueOnce(null);

    await expect(api.forkSession("parent-1")).resolves.toBeNull();
    expect(bridge.invoke.mock.calls).toEqual([["session:fork", "parent-1", undefined]]);
  });

  it("passes an explicit worktree option through without creating it in the renderer", async () => {
    const options = { upToMessageId: "user-1", worktree: true };
    bridge.invoke.mockResolvedValueOnce({ id: "fork-1" });

    await api.forkSession("parent-1", options);
    expect(bridge.invoke.mock.calls).toEqual([["session:fork", "parent-1", options]]);
  });
});

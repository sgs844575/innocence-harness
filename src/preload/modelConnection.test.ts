import { expect, it, vi } from "vitest";
import type { InnocenceCodeApi } from "../shared/ipc";

const bridge = vi.hoisted(() => ({ exposeInMainWorld: vi.fn(), invoke: vi.fn() }));
vi.mock("electron", () => ({ contextBridge: bridge, ipcRenderer: { invoke: bridge.invoke } }));
import "./index";

it("sends only model identity for a probe and session identity for an estimate", async () => {
  const api: InnocenceCodeApi = bridge.exposeInMainWorld.mock.calls.find(([name]) => name === "innocencecode")![1];
  bridge.invoke.mockResolvedValueOnce({ ok: false, code: "auth" });
  await expect(api.testProviderConnection("profile", "model")).resolves.toEqual({ ok: false, code: "auth" });
  await api.getSessionCost("chat");
  expect(bridge.invoke.mock.calls).toEqual([
    ["settings:test-connection", "profile", "model"],
    ["session:cost", "chat"],
  ]);
});

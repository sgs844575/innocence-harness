import type { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";
import { IPC, type InnocenceCodeApi } from "../shared/ipc";

const bridge = vi.hoisted(() => ({ exposeInMainWorld: vi.fn(), invoke: vi.fn() }));
vi.mock("electron", async () => {
  const { EventEmitter } = await import("node:events");
  return {
    contextBridge: { exposeInMainWorld: bridge.exposeInMainWorld },
    ipcRenderer: Object.assign(new EventEmitter(), { invoke: bridge.invoke }),
  };
});

import { ipcRenderer } from "electron";
import "./index";

const api: InnocenceCodeApi = bridge.exposeInMainWorld.mock.calls.find(([name]) => name === "innocencecode")![1];

describe("permission preload bridge", () => {
  it("keeps the legacy argument count and forwards the exact note and preview token", async () => {
    const options = { note: "  请保留原文。\n  ", save: { token: "preview" } };
    bridge.invoke.mockResolvedValue({ ok: false, reasonCode: "stale" });
    await api.respondChatPermission("first", "allow");
    expect(await api.respondChatPermission("second", "deny", options)).toEqual({ ok: false, reasonCode: "stale" });
    await api.chatPendingPermissions("chat");
    await api.previewPermissionRule("second", "deny");
    await api.listPermissionRules("chat");
    await api.revokePermissionRule("chat", "entry");
    expect(bridge.invoke.mock.calls).toEqual([
      [IPC.chatPermissionRespond, "first", "allow"],
      [IPC.chatPermissionRespond, "second", "deny", options],
      [IPC.chatPendingPermissions, "chat"],
      [IPC.permissionRulePreview, "second", "deny"],
      [IPC.permissionRulesList, "chat"],
      [IPC.permissionRuleRevoke, "chat", "entry"],
    ]);
  });

  it("forwards only settlement data and releases the subscription", () => {
    const settled = vi.fn();
    const off = api.onChatPermissionSettled(settled);
    const payload = { sessionId: "chat", requestId: "first" };
    const channel: EventEmitter = ipcRenderer;
    channel.emit(IPC.chatPermissionSettled, {}, payload);
    off();
    channel.emit(IPC.chatPermissionSettled, {}, payload);
    expect(settled.mock.calls).toEqual([[payload]]);
    expect(channel.listenerCount(IPC.chatPermissionSettled)).toBe(0);
  });
});

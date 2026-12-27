import type { EventEmitter } from "node:events";
import { expect, it, vi } from "vitest";
import type { InnocenceCodeApi } from "../shared/ipc";

const bridge = vi.hoisted(() => ({ expose: vi.fn(), invoke: vi.fn() }));
vi.mock("electron", async () => {
  const { EventEmitter } = await import("node:events");
  return {
    contextBridge: { exposeInMainWorld: bridge.expose },
    ipcRenderer: Object.assign(new EventEmitter(), { invoke: bridge.invoke }),
  };
});
import { ipcRenderer } from "electron";
import "./index";

it("更新桥只转发固定操作，不接受下载地址或文件名，订阅可释放", async () => {
  const api: InnocenceCodeApi = bridge.expose.mock.calls.find(([name]) => name === "innocencecode")![1];
  await api.getAppUpdate();
  await api.checkAppUpdate();
  await api.downloadAppUpdate();
  await api.installAppUpdate();
  expect(bridge.invoke.mock.calls).toEqual([
    ["app-update:get"], ["app-update:check"], ["app-update:download"], ["app-update:install"],
  ]);
  const receive = vi.fn();
  const unsubscribe = api.onAppUpdate(receive);
  const channel = ipcRenderer as unknown as EventEmitter;
  channel.emit("app-update:changed", {}, { phase: "checking" });
  unsubscribe();
  channel.emit("app-update:changed", {}, { phase: "current" });
  expect(receive.mock.calls).toEqual([[{ phase: "checking" }]]);
  expect(channel.listenerCount("app-update:changed")).toBe(0);
});

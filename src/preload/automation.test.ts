import { expect, it, vi } from "vitest";
import type { AutomationApi } from "../shared/automationIpc";

const bridge = vi.hoisted(() => ({ exposeInMainWorld: vi.fn(), invoke: vi.fn() }));
vi.mock("electron", () => ({ contextBridge: bridge, ipcRenderer: { invoke: bridge.invoke } }));
import "./index";

const api: AutomationApi = bridge.exposeInMainWorld.mock.calls.find(([name]) => name === "innocencecode")![1];

it("删除操作保留空值与在途编号，同时兼容旧接口的参数数量", async () => {
  await api.deleteAutomation("id");
  await api.deleteAutomation("id", 2);
  await api.deleteAutomation("id", 2, null);
  await api.deleteAutomation("id", 2, "active");
  expect(bridge.invoke.mock.calls).toEqual([
    ["automation:delete", "id"], ["automation:delete", "id", 2],
    ["automation:delete", "id", 2, null], ["automation:delete", "id", 2, "active"],
  ]);
});

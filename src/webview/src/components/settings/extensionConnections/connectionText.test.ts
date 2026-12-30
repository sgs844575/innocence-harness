import { expect, it } from "vitest";
import type { ConnectionRow } from "../../../../../shared/extensionConnectionsIpc";
import { extensionConnectionsEnUS, extensionConnectionsZhCN } from "../../../lib/extensionConnectionsI18n";
import { activity, clock, explanation, sourceName, statusText, toolCount, transport, usage } from "./connectionText";

const row: ConnectionRow = {
  name: "test", connectionId: "id", source: "user", state: "working", reason: "checking", transport: "stdio",
  recent: [], requests: [], users: 1, attempts: 0, canRetry: false, version: 1, changedAt: 0,
};

it.each([extensionConnectionsZhCN, extensionConnectionsEnUS])("所有已核实的来源、传输、状态和诊断都有双语文本", dict => {
  function label(key: string) {
    const text = dict[("extension.connections." + key) as keyof typeof dict];
    expect(text).toBeTruthy();
    return text;
  }
  for (const reason of Object.keys(activity) as ConnectionRow["reason"][]) {
    expect(explanation({ ...row, reason }, label)).toBeTruthy();
    expect(label(activity[reason])).toBeTruthy();
  }
  for (const state of ["working", "on", "off", "auth", "idle", "backoff", "failure"] as const)
    expect(statusText({ ...row, state, reason: "firstTry" }, label)).toBeTruthy();
  for (const source of ["project", "user", "group", "plugin", "unknown"] as const)
    expect(sourceName({ ...row, source }, label, false)).toBeTruthy();
  expect(new Set(Object.values(transport)).size).toBe(4);
  expect(usage(0, label)).toBe(label("noClients"));
  expect(usage(1, label)).toBe(label("solo"));
  expect(usage(3, label)).toContain("3");
  expect(toolCount({ ...row, tools: 2 }, label)).toBe("—");
  expect(toolCount({ ...row, state: "on", tools: 1 }, label)).toBe(label("oneTool"));
  expect(toolCount({ ...row, state: "on", tools: 0 }, label)).toBe(label("noTools"));
  expect(clock(label("locale"))(Number.NaN)).toBe("—");
});

it("首次列工具与重连核实采用不同提醒，不暗示首次服务曾经中断", () => {
  expect(explanation(row, key => key)).toBe("firstCheck");
  expect(explanation({ ...row, attempts: 1 }, key => key)).toBe("checkingHint");
});

it("同一会话里两个同名服务用配置组区分，名称受占用时明确说明", () => {
  const first = { ...row, state: "on" as const, source: "group" as const, group: "primary 123", routeId: "main" };
  const second = { ...first, group: "primary 456", reason: "conflict" as const, tools: 0 };
  expect(sourceName(first, key => key, true)).not.toEqual(sourceName(second, key => key, true));
  expect(explanation(second, key => key)).toBe("conflict");
  expect(toolCount(second, key => key)).toBe("unregistered");
});

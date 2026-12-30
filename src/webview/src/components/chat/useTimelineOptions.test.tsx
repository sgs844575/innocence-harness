// @vitest-environment jsdom
import { cleanup, renderHook } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { ChatPermissionEvent, HarnessSettings } from "../../../../shared/ipc";
import { useCodeAppearance, useTimelineAction, useTimelineOptions } from "./useTimelineOptions";

// B5 行级 memo 的回调契约独立验收：useTimelineAction 返回的引用必须稳定（让
// memo 行跳过重渲染），但调用时永远走最新闭包；撤下动作（undefined）时控件也
// 撤下。useTimelineOptions 的 base/pending/code 引用只在真实依赖变化时更换。

afterEach(cleanup);

it("稳定回调引用跨重渲染不变，但调用永远走最新闭包", () => {
  const first = vi.fn();
  const latest = vi.fn();
  const { result, rerender } = renderHook(({ action }) => useTimelineAction(action), {
    initialProps: { action: first as ((id: string) => void) | undefined },
  });
  const stable = result.current;
  expect(stable).toBeTypeOf("function");
  stable!("a");
  expect(first).toHaveBeenCalledExactlyOnceWith("a");
  rerender({ action: latest });
  // 引用不变 → memo 行不重渲染。
  expect(result.current).toBe(stable);
  result.current!("b");
  expect(first).toHaveBeenCalledTimes(1);
  expect(latest).toHaveBeenCalledExactlyOnceWith("b");
});

it("撤下动作时返回 undefined，重新提供时恢复稳定回调", () => {
  const action = vi.fn();
  const { result, rerender } = renderHook(({ action }) => useTimelineAction(action), {
    initialProps: { action: action as ((id: string) => void) | undefined },
  });
  expect(result.current).toBeTypeOf("function");
  rerender({ action: undefined });
  expect(result.current).toBeUndefined();
  rerender({ action });
  expect(result.current).toBeTypeOf("function");
  result.current!("c");
  expect(action).toHaveBeenCalledExactlyOnceWith("c");
});

it("code 外观引用只在主题对或行号开关变化时更换", () => {
  const settings = (patch: Partial<HarnessSettings>) => ({ ...patch }) as HarnessSettings;
  const { result, rerender } = renderHook(({ s }) => useCodeAppearance(s), {
    initialProps: { s: settings({ codeThemeLight: "l", codeThemeDark: "d", codeLineNumbers: true }) },
  });
  const first = result.current;
  rerender({ s: settings({ codeThemeLight: "l", codeThemeDark: "d", codeLineNumbers: true }) });
  expect(result.current).toBe(first);
  rerender({ s: settings({ codeThemeLight: "l", codeThemeDark: "d", codeLineNumbers: false }) });
  expect(result.current).not.toBe(first);
  expect(result.current.lineNumbers).toBe(false);
});

it("base 显示引用只在分组/思考/todo/aggregate 偏好变化时更换，pending 随权限集合变化", () => {
  const settings = (patch: Partial<HarnessSettings>) => ({ ...patch }) as HarnessSettings;
  const request = (invocationId: string): ChatPermissionEvent => ({
    sessionId: "s", messageId: "m", requestId: invocationId, toolName: "Read", args: {},
    invocationId, origin: { kind: "main" }, resource: { kind: "path", action: "read", scope: "x" },
  });
  const { result, rerender } = renderHook(
    ({ s, requests }) => useTimelineOptions(s, "s", requests, null),
    { initialProps: { s: settings({}), requests: undefined as ChatPermissionEvent[] | undefined } },
  );
  const base = result.current.base;
  expect(result.current.pending).toBeUndefined();
  // 无关设置字段变化（不影响显示）→ base 引用不变。
  rerender({ s: settings({ workspaceRoot: "/other" }), requests: undefined });
  expect(result.current.base).toBe(base);
  // 分组偏好变化 → base 更换。
  rerender({ s: settings({ groupExploreTools: false }), requests: undefined });
  expect(result.current.base).not.toBe(base);
  // 权限到达 → pending 出现且按消息隔离。
  rerender({ s: settings({}), requests: [request("inv")] });
  expect(result.current.pending?.pendingByMessage?.get("m")).toEqual(new Set(["inv"]));
  // 权限撤销 → pending 撤下。
  rerender({ s: settings({}), requests: undefined });
  expect(result.current.pending).toBeUndefined();
});
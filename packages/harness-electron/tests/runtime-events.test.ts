// runtime-events：HarnessEvent → 宿主钩子的转译。固定 invocationId 透传：
// 工具调用/结果部分带上每次调用的关联键，供宿主把子代理运行接到时间线行上。
import { describe, expect, it } from "vitest";
import type { HarnessEvent } from "@innocenceharness/harness-session";
import type { RuntimeHooks } from "../src/runtime-types";
import { forwardHarnessEvent } from "../src/runtime-events";

function captureHooks(): RuntimeHooks & { parts: unknown[] } {
  const parts: unknown[] = [];
  return {
    parts,
    onDelta: () => {},
    onTool: (_sessionId, _messageId, part) => parts.push(part),
    onThinking: () => {},
    onCompleted: () => {},
    onError: () => {},
    askPermission: async () => "deny",
    log: () => {},
  };
}

describe("forwardHarnessEvent", () => {
  it.each(["success", "error", "aborted", "timeout", "unstable"] as const)(
    "逐次透传工具终态 %s，不按正文猜测结果",
    outcome => {
      const hooks = captureHooks();
      forwardHarnessEvent(hooks, "s1", "m1", {
        type: "toolResult", toolCallId: "same", invocationId: "first", content: "cancelled",
        durationMs: 1, isError: outcome !== "success", outcome,
      });
      expect(hooks.parts).toMatchObject([{ invocationId: "first", outcome }]);
    },
  );

  it("显式空编号不降级为旧事件", () => {
    const hooks = captureHooks();
    const receipts: unknown[] = [];
    hooks.onPermission = (_session, _message, event) => receipts.push(event);
    forwardHarnessEvent(hooks, "s1", "m1", {
      type: "permission", id: "call", invocationId: "", toolName: "Read",
      resolution: { decision: "allow", via: "ask", reason: "scope" },
    });
    expect(receipts).toMatchObject([{ invocationId: "" }]);
  });

  it("forwards a saved image alongside the matching result", () => {
    const hooks = captureHooks();
    const previewRef = { key: `sha256:${"1".repeat(64)}`, mediaType: "image/jpeg", byteLength: 12 };
    forwardHarnessEvent(hooks, "s1", "m1", {
      type: "toolResult", toolCallId: "read", content: "image", durationMs: 12, previewRef,
    });
    expect(hooks.parts).toMatchObject([{ toolCallId: "read", previewRef }]);
  });

  it("forwards invocationId on toolCall and toolResult parts", () => {
    const hooks = captureHooks();
    const call: HarnessEvent = {
      type: "toolCall",
      id: "call-1",
      call: { toolName: "Task", args: { prompt: "查" } },
      invocationId: "inv-7",
    };
    const result: HarnessEvent = {
      type: "toolResult",
      toolCallId: "call-1",
      content: "完成",
      durationMs: 12,
      invocationId: "inv-7",
    };

    forwardHarnessEvent(hooks, "s1", "m1", call);
    forwardHarnessEvent(hooks, "s1", "m1", result);

    expect(hooks.parts[0]).toMatchObject({
      type: "toolCall",
      id: "call-1",
      toolName: "Task",
      invocationId: "inv-7",
    });
    expect(hooks.parts[1]).toMatchObject({
      type: "toolResult",
      toolCallId: "call-1",
      durationMs: 12,
      invocationId: "inv-7",
    });
  });

  it("forwards a sanitized permission receipt when the host opted in", () => {
    const hooks = captureHooks();
    const receipts: unknown[] = [];
    hooks.onPermission = (_sessionId, _messageId, event) => receipts.push(event);
    const note = "private denial note";

    forwardHarnessEvent(hooks, "s1", "m1", {
      type: "permission",
      id: "call-9",
      toolName: "Read",
      origin: { kind: "subagent", childId: "child-3", routeId: "route-2" },
      resolution: {
        decision: "deny",
        via: "denyRule",
        source: "project",
        reason: `Rule matched.\n\n${note}`,
      },
    });

    expect(receipts).toEqual([{
      type: "permission",
      id: "call-9",
      toolName: "Read",
      origin: { kind: "subagent", childId: "child-3", routeId: "route-2" },
      resolution: { decision: "deny", via: "denyRule", source: "project" },
    }]);
    expect(JSON.stringify(receipts)).not.toContain(note);
  });

  it("keeps legacy permission events working without an onPermission hook", () => {
    const hooks = captureHooks();
    expect(() => forwardHarnessEvent(hooks, "s1", "m1", {
      type: "permission",
      id: "legacy-call",
      toolName: "Read",
      resolution: { decision: "allow", via: "ask", reason: "legacy" },
    })).not.toThrow();
    expect(hooks.parts).toEqual([]);
  });

  it("contextUsage 事件经可选回调透传（未提供回调时静默跳过）", () => {
    const hooks = captureHooks();
    const seen: Array<{ sessionId: string; snapshot: unknown }> = [];
    const event: HarnessEvent = {
      type: "contextUsage",
      snapshot: {
        inputTokens: 100,
        breakdown: { systemPrompt: 60, skills: 0, systemTools: 20, mcpTools: 0, messages: 20, other: 0 },
        cache: { inputTokens: 100, cachedInputTokens: 50 },
        modelId: "m",
      },
    };

    forwardHarnessEvent(hooks, "s1", "m1", event, (sessionId, snapshot) => seen.push({ sessionId, snapshot }));
    // 未提供回调：不得抛错。
    forwardHarnessEvent(hooks, "s1", "m1", event);

    expect(seen).toEqual([{ sessionId: "s1", snapshot: event.snapshot }]);
  });
});

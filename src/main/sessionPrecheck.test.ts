import { describe, expect, it, vi } from "vitest";
import { DEFAULT_SETTINGS } from "@innocenceharness/harness-electron";
import type { PermissionClassificationInput } from "@innocenceharness/harness-permissions";
import { createMockProvider } from "@innocenceharness/provider-mock";
import { sessionPrecheck } from "./sessionPrecheck";

const input: PermissionClassificationInput = {
  request: { toolName: "Read", args: { path: "guide.md", limit: 20 }, resource: { kind: "path", action: "read", scope: "guide.md" } },
  tool: { readOnly: true, sideEffect: "unknown" },
  recentDenials: [{ toolName: "Write", args: { content: "private" }, resource: { kind: "path", action: "write", scope: "other.md" }, via: "ask", reason: "Denied" }],
};

describe("session precheck factory", () => {
  it.each([false, undefined, 1, "true"])("leaves the model untouched for %j", (value) => {
    const resolve = vi.fn();
    expect(sessionPrecheck({ ...DEFAULT_SETTINGS, permissionClassifier: value as boolean }, resolve)).toBeUndefined();
    expect(resolve).not.toHaveBeenCalled();
  });

  it("预检只持有活动服务和当前模型的快照，仅发送已披露的调用及拒绝摘要", async () => {
    const active = {
      ...DEFAULT_SETTINGS.profiles[0]!, id: "first", enabled: true, apiKey: "active",
      models: [{ id: "fixture", source: "manual" as const }, { id: "other", source: "manual" as const }],
    };
    const snapshot = {
      ...DEFAULT_SETTINGS, permissionClassifier: true, activeModel: "fixture", activeProfileId: active.id,
      profiles: [active, { ...active, id: "second", apiKey: "unrelated" }],
    };
    const model = { id: "fixture" } as never;
    const resolve = vi.fn(async () => ({ ...createMockProvider({ turns: [] }), model }));
    const classify = vi.fn(async () => ({ verdict: { decision: "allow" as const, reason: "Read the guide." }, metadata: {} as never }));
    const precheck = sessionPrecheck(snapshot, resolve, { verdictService: { classify } })!;
    active.apiKey = "later";
    expect(resolve).not.toHaveBeenCalled();
    await expect(precheck.classifyDetailed!(input)).resolves.toMatchObject({ decision: "allow" });
    await expect(precheck.classifyDetailed!(input)).resolves.toMatchObject({ cached: true });
    expect(resolve).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      activeProfileId: "first", activeModel: "fixture",
      profiles: [expect.objectContaining({ id: "first", apiKey: "active", models: [active.models[0]] })],
    }));
    expect(classify).toHaveBeenCalledExactlyOnceWith({
      model, signal: expect.any(AbortSignal),
      subject: { ...input.request, ...input.tool, recentDenials: [{ toolName: "Write", resource: input.recentDenials[0].resource, via: "ask", reason: "Denied" }] },
    });
  });

  it("falls back when the provider has no model and does not expose model errors", async () => {
    const log = vi.fn();
    const resolve = vi.fn(async () => createMockProvider({ turns: [] }));
    resolve.mockRejectedValueOnce(new Error("private detail"));
    const precheck = sessionPrecheck({ ...DEFAULT_SETTINGS, permissionClassifier: true }, resolve, { log })!;
    for (let i = 0; i < 2; i += 1) {
      await expect(precheck.classifyDetailed!(input)).resolves.toEqual({ decision: "ask", fallback: "error" });
    }
    expect(resolve).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(log.mock.calls)).not.toContain("private detail");
  });
});

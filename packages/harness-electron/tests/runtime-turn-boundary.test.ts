import { afterEach, describe, expect, it, vi } from "vitest";
import { createMockProvider, type MockTurn } from "@innocenceharness/provider-mock";
import { DEFAULT_SETTINGS, HarnessRuntime, staticSpineSuite, type RuntimeOptions, type RuntimeSendRequest } from "../src";

type Boundary = NonNullable<RuntimeOptions["runWithTurn"]>;
let runtime: HarnessRuntime;
afterEach(() => runtime?.disposeAll());

function build(runWithTurn: Boundary, options: Partial<RuntimeOptions> = {}, turns: MockTurn[] = []) {
  const onChat = vi.fn();
  const onCompleted = vi.fn();
  const onError = vi.fn();
  const pluginsForSession = vi.fn(() => []);
  runtime = new HarnessRuntime({
    settings: () => ({ ...DEFAULT_SETTINGS, workspaceRoot: "ignored" }),
    workspaceRootFor: ({ sessionId }) => `workspace-${sessionId}`,
    runWithTurn,
    sessionSpine: () => staticSpineSuite(),
    pluginsForSession,
    providerFactory: () => createMockProvider({ turns, onChat }),
    hooks: {
      onError, onCompleted, onTool() {}, onDelta() {}, onThinking() {}, log() {},
      askPermission: async () => "allow",
    },
    ...options,
  });
  const send = (messageId: string, changes: Partial<RuntimeSendRequest> = {}) => runtime.send({
    sessionId: "a", taskId: "", routeId: "", messageId, text: messageId, ...changes,
  });
  return { send, pluginsForSession, onCompleted, onError, onChat };
}

describe("普通主会话运行边界", () => {
  it("复用会话时按实际出队逐轮捕获，已取消请求不占用轮次", async () => {
    const ids: string[] = [];
    const aborted = new AbortController();
    const { send, pluginsForSession } = build(async (scope, run) => {
      expect(scope).toMatchObject({ sessionId: "a", routeId: "main", workspaceRoot: "workspace-a" });
      ids.push(scope.turnId);
      return run();
    });
    const first = send("first");
    const cancelled = send("cancelled", { signal: aborted.signal });
    const second = send("second", { routeId: "main", origin: { kind: "main" } });
    aborted.abort();
    await Promise.all([first, cancelled, second]);
    expect(ids).toEqual(["first", "second"]);
    expect(pluginsForSession).toHaveBeenCalledTimes(1);
  });

  it("并入当前轮的引导不新开记录，未消费升级排队的引导独立记录", async () => {
    const ids: string[] = [];
    let followup: Promise<void> | undefined;
    const { send, onError } = build(async (scope, run) => {
      ids.push(scope.turnId);
      return run();
    }, {
      providerFactory: () => createMockProvider({
        turns: [{ text: "first" }, { text: "after" }],
        onChat: () => { followup ??= send("late", { interactionMode: "steer" }); },
      }),
    });
    await Promise.all([send("initial"), send("early", { interactionMode: "steer" })]);
    await followup;
    expect(onError).not.toHaveBeenCalled();
    expect(ids).toEqual(["initial", "late"]);
  });

  it("任务、非主路由、后台、队友与子代理都不进入普通会话观察", async () => {
    const boundary = vi.fn<Boundary>(async (_scope, run) => run());
    const { send, onCompleted } = build(boundary, {
      permissionOriginFor: (context) => context.messageId === "indirect" ? { kind: "background" } : undefined,
    });
    await send("task", { taskId: "t" });
    await send("other", { routeId: "fork" });
    for (const kind of ["background", "teammate", "subagent"] as const) await send(kind, { origin: { kind } });
    await send("indirect");
    expect(boundary).not.toHaveBeenCalled();
    expect(onCompleted).toHaveBeenCalledTimes(6);
  });

  it.each(["before", "after"])("边界 %s 失败时原始对话仍只执行一次", async (phase) => {
    const { send, onError, onCompleted, onChat } = build(async (_scope, run) => {
      if (phase === "after") await run();
      throw new Error("private-capture-error");
    });
    await send("one");
    expect(onError).not.toHaveBeenCalled();
    expect(onChat).toHaveBeenCalledOnce();
    expect(onCompleted).toHaveBeenCalledOnce();
  });

  it("观察端失败不遮蔽真实运行错误或额外运行一次", async () => {
    const attempts = vi.fn();
    const { send, onError } = build(async (_scope, run) => {
      try { return await run(); } finally { throw new Error("private-capture-error"); }
    }, {
      providerFactory: () => ({
        id: "test",
        async *chat() { attempts(); throw new Error("agent failure"); },
      }),
    });
    await send("one");
    expect(attempts).toHaveBeenCalledOnce();
    expect(onError).toHaveBeenCalledOnce();
    expect(onError.mock.calls[0]?.[2]).not.toContain("private-capture-error");
  });
});

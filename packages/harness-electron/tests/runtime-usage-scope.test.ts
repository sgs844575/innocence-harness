import { AsyncLocalStorage } from "node:async_hooks";
import { expect, it } from "vitest";
import { DEFAULT_SETTINGS, HarnessRuntime, staticSpineSuite, type RuntimeSendRequest } from "../src";

it("每次真正出队采用请求自身的归属，任务、普通会话与后台不会借用前一轮", async () => {
  const scopes = new AsyncLocalStorage<string>();
  const calls: string[] = [];
  const errors: string[] = [];
  const done: string[] = [];
  let signal!: () => void, release!: () => void;
  const entered = new Promise<void>((resolve) => { signal = resolve; });
  const ready = new Promise<void>((resolve) => { release = resolve; });
  const runtime = new HarnessRuntime({
    settings: () => DEFAULT_SETTINGS, pluginsForSession: () => [], sessionSpine: staticSpineSuite,
    providerFactory: () => ({
      id: "fixture",
      async *chat({ messages }) {
        const text = messages.at(-1)!.parts[0]!;
        const name = text.type === "text" ? text.text : "";
        if (name === "first") { signal(); await ready; }
        await Promise.resolve();
        calls.push(name + "/" + scopes.getStore());
        yield { type: "text", text: "done" };
      },
    }),
    hooks: {
      onCompleted: (_, id) => done.push(id), onError: (_, _id, e) => errors.push(e),
      onDelta() {}, onTool() {}, onThinking() {}, log() {}, askPermission: async () => "deny",
    },
  });
  const invoke = (id: string, name: string, scope: string, route: Partial<RuntimeSendRequest> = {}) =>
    runtime.send({ sessionId: id, taskId: "", routeId: "main", messageId: name, text: name, ...route,
      runInScope: (run) => scopes.run(scope, run) });
  try {
    const first = invoke("session", "first", "automation");
    await entered;
    const next = invoke("session", "next", "human");
    await invoke("job", "background", "background", { origin: { kind: "background", routeId: "main" } });
    await invoke("task", "other", "teammate", { taskId: "task", routeId: "branch",
      origin: { kind: "teammate", routeId: "branch", taskId: "task" } });
    release();
    await Promise.all([first, next]);
    expect(errors).toEqual([]);
    expect(calls).toEqual(["background/background", "other/teammate", "first/automation", "next/human"]);
    expect(done).toEqual(["background", "other", "first", "next"]);
    expect(scopes.getStore()).toBeUndefined();
  } finally {
    release();
    await runtime.disposeAll();
    scopes.disable();
  }
});

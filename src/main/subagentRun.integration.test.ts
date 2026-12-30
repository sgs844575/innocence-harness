import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { DEFAULT_SETTINGS, HarnessRuntime, staticSpineSuite } from "@innocenceharness/harness-electron";
import { createScopedSubagentPlugin, presetCatalog, type SavedPreset } from "@innocenceharness/plugin-subagent";
import type { Provider } from "@innocenceharness/harness-providers";
import { IPC, type SubagentLifecycleEvent } from "../shared/ipc";
import { createRuntimeHooks } from "./runtimeHooks";
import {
  createSession, initSessionStore, listSubagentHistory, runtimeTranscriptFileFor,
} from "./sessions";

const send = vi.hoisted(() => vi.fn());
vi.mock("./appWindow", () => ({ getMainWindow: () => ({ isDestroyed: () => false, webContents: { send } }) }));
vi.mock("./logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

it("辅助会话环境的真实 Task 首跑、续跑、停止和重启，保留当时实际优先命中的项目预设名", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "subagent-run-"));
  const project = path.join(dir, "project");
  const user = path.join(dir, "user");
  const custom: SavedPreset = {
    id: "review", title: "User reviewer", description: "Review changes",
    systemPrompt: "Inspect the local test assignment.", tools: "readOnly", enabled: true,
  };
  let runtime: HarnessRuntime | undefined;
  try {
    initSessionStore(dir);
    const { id } = createSession({ aux: true, workspaceRoot: project });
    const peer = createSession().id;
    await presetCatalog.save(user, custom, true);
    await presetCatalog.save(project, { ...custom, title: "Project reviewer" }, true);
    const events = () => send.mock.calls.filter(([channel]) => channel === IPC.subagentLifecycle)
      .map(([, event]) => event as SubagentLifecycleEvent);
    let parent = 0;
    let child = 0;
    let entered!: () => void;
    const active = new Promise<void>(resolve => { entered = resolve; });
    const provider: Provider = {
      id: "fixture",
      async *chat(request) {
        if (request.system.includes(custom.systemPrompt)) {
          if (++child === 1) {
            yield { type: "text", text: "Private report." };
          } else {
            entered();
            await new Promise<void>(resolve => {
              if (request.signal?.aborted) resolve();
              else request.signal?.addEventListener("abort", () => resolve(), { once: true });
            });
          }
          return;
        }
        const step = ++parent;
        if (step === 1 || step === 3) {
          yield {
            type: "toolCall", id: "repeated", toolName: "Task",
            args: step === 1 ? { agentType: "review", prompt: "Private task." }
              : { resume: events()[0]!.childId, prompt: "Private follow-up.", description: "Private follow-up." },
          };
        } else yield { type: "text", text: "Done." };
      },
    };
    const hooks = createRuntimeHooks(new Map());
    runtime = new HarnessRuntime({
      settings: () => ({ ...DEFAULT_SETTINGS, workspaceRoot: project, permissionMode: "full" }),
      sessionSpine: staticSpineSuite, providerFactory: () => provider,
      pluginsForSession: async () => [await createScopedSubagentPlugin(user, project, [
        { ...custom, title: "Contributed reviewer" },
      ])],
      transcriptFileFor: runtimeTranscriptFileFor,
      hooks: {
        ...hooks, askPermission: async () => "deny",
        onError: (_s, _m, error) => { throw new Error(error); },
      },
    });
    const turn = (messageId: string) => runtime!.send({
      sessionId: id, taskId: "", routeId: "main", text: "Review.", messageId,
    });
    await turn("first");
    const start = events()[0]!;
    expect(start.recordId).toEqual(expect.any(String));
    expect(listSubagentHistory(id)[0]?.event.recordId).toBe(start.recordId);
    expect(start).toMatchObject({
      parentSessionId: id, status: "started", displayName: "Project reviewer", agentType: "review",
      canCancel: true, description: "", parentInvocationId: expect.any(String), prompt: "Private task.",
    });
    expect(runtime.listLiveSubagents()).toEqual([]);
    await presetCatalog.save(project, { ...custom, title: "Changed" }, false);
    const again = turn("next");
    await Promise.race([active, again]);
    const resumed = events().find(event => event.resumed)!;
    expect(resumed).toMatchObject({
      childId: start.childId, parentSessionId: id, displayName: "Project reviewer",
      parentInvocationId: expect.any(String), canCancel: true, prompt: "Private follow-up.", description: "",
    });
    expect(resumed.parentInvocationId).not.toBe(start.parentInvocationId);
    const live = runtime.listLiveSubagents();
    expect(live).toMatchObject([{
      parentSessionId: id, childId: start.childId, parentInvocationId: resumed.parentInvocationId,
      displayName: "Project reviewer", phase: "running", canCancel: true, description: "",
    }]);
    expect(JSON.stringify(live)).not.toMatch(/prompt|Private|final|Changed/);
    expect(runtime.cancelSubagent(peer, start.childId, resumed.parentInvocationId)).toBe(false);
    expect(runtime.cancelSubagent(id, start.childId, start.parentInvocationId)).toBe(false);
    expect(runtime.cancelSubagent(id, start.childId, resumed.parentInvocationId)).toBe(true);
    await again;
    expect(events().at(-1)?.status).toBe("cancelled");
    await runtime.disposeAll();
    await presetCatalog.remove(project, custom.id);
    initSessionStore(dir);
    expect(listSubagentHistory(peer)).toEqual([]);
    const archive = listSubagentHistory(id);
    expect(archive.filter(({ event }) => event.status === "started" || event.resumed).map(({ event }) => [
      event.displayName, event.parentInvocationId,
    ])).toEqual([["Project reviewer", start.parentInvocationId], ["Project reviewer", resumed.parentInvocationId]]);
    expect(JSON.stringify(archive)).not.toMatch(/canCancel|Changed/);
  } finally {
    await runtime?.disposeAll();
    rmSync(dir, { recursive: true, force: true });
  }
});

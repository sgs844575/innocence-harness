import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { DEFAULT_SETTINGS, HarnessRuntime, staticSpineSuite } from "@innocenceharness/harness-electron";
import { ToolExecutionError, TOOL_UNSTABLE, type Tool } from "@innocenceharness/harness-tools";
import { BUILTIN_PRESETS, SubagentPlugin } from "@innocenceharness/plugin-subagent";
import type { Provider } from "@innocenceharness/harness-providers";
import { IPC, type ChatMessage, type SubagentLifecycleEvent } from "../shared/ipc";
import { pairToolCalls } from "../shared/toolPairing";
import { createRuntimeHooks } from "./runtimeHooks";
import {
  appendMessage, createSession, forkSession, initSessionStore, listMessages, listSubagentHistory,
  runtimeTranscriptFileFor, truncateMessagesFrom,
} from "./sessions";

const send = vi.hoisted(() => vi.fn());
vi.mock("./appWindow", () => ({ getMainWindow: () => ({ isDestroyed: () => false, webContents: { send } }) }));
vi.mock("./logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

const states = ["success", "error", "aborted", "timeout", "unstable"] as const;

function results(messages: readonly ChatMessage[]) {
  return messages.flatMap(message => pairToolCalls(message.parts, message.streaming))
    .filter(({ call }) => call.toolName === "Probe")
    .map(({ call, result }) => [call.invocationId, result?.invocationId, result?.outcome, result?.isError]);
}

it.each([false, true])("主辅会话、子代理、归档、分叉与重发保持逐项终态，辅助 %s", async aux => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "tool-outcome-"));
  let runtime: HarnessRuntime | undefined;
  try {
    send.mockClear();
    initSessionStore(dir);
    const { id } = createSession({ aux, workspaceRoot: dir });
    appendMessage(id, { id: "input", role: "user", parts: [{ type: "text", text: "Run." }], createdAt: 1 });
    appendMessage(id, { id: "reply", role: "assistant", parts: [], streaming: true, createdAt: 2 });
    const entered = new Set<boolean>();
    const modelFields: string[] = [];
    const provider: Provider = {
      id: "fixture",
      async *chat({ system, messages }) {
        for (const { parts } of messages) {
          for (const part of parts) if (part.type === "toolResult") modelFields.push(...Object.keys(part));
        }
        const child = system.includes(BUILTIN_PRESETS[0]!.systemPrompt);
        if (entered.has(child)) {
          yield { type: "text", text: "Done." };
          return;
        }
        entered.add(child);
        for (const [index] of states.entries()) {
          yield { type: "toolCall", id: "reused", toolName: "Probe", args: { index } };
        }
        if (!child) yield { type: "toolCall", id: "task", toolName: "Task", args: { agentType: "explore", prompt: "Check." } };
      },
    };
    const probe: Tool = {
      name: "Probe", description: "Check one item.", parameters: { type: "object" },
      readOnly: true, sideEffect: "none", permissionResource: () => ({ action: "read", kind: "test", scope: "one" }),
      async execute({ index }) {
        const outcome = states[Number(index)];
        if (outcome === "unstable") throw new ToolExecutionError(TOOL_UNSTABLE, "cancelled");
        return {
          content: "cancelled", isError: outcome !== "success",
          ...(outcome === "aborted" || outcome === "timeout" ? { outcome } : {}),
        };
      },
    };
    runtime = new HarnessRuntime({
      settings: () => ({ ...DEFAULT_SETTINGS, workspaceRoot: dir, permissionMode: "full" }),
      sessionSpine: staticSpineSuite, providerFactory: () => provider,
      pluginsForSession: () => [SubagentPlugin, { name: "probe", activate(ctx) { ctx.registerTool(probe); } }],
      transcriptFileFor: runtimeTranscriptFileFor,
      hooks: { ...createRuntimeHooks(new Map()), onError: (_session, _id, error) => { throw new Error(error); } },
    });
    await runtime.send({ sessionId: id, routeId: "main", taskId: "", messageId: "reply", text: "Run." });
    expect(entered.size).toBe(2);
    expect(modelFields).toContain("content");
    expect(modelFields).not.toContain("outcome");
    const live = results(listMessages(id));
    expect(live.map(row => row[2])).toEqual(states);
    expect(live.map(row => row[3])).toEqual([false, true, true, true, true]);
    expect(new Set(live.map(([call]) => call)).size).toBe(5);
    expect(live.every(([call, result]) => call && call === result)).toBe(true);
    const agents = send.mock.calls.filter(([channel]) => channel === IPC.subagentLifecycle)
      .map(([, event]) => (event as SubagentLifecycleEvent).tool);
    const childResults = agents.filter(tool => tool?.phase === "result");
    expect(childResults.map(tool => tool?.outcome).sort()).toEqual([...states].sort());
    await runtime.disposeAll();
    initSessionStore(dir);
    expect(results(listMessages(id))).toEqual(live);
    const archived = listSubagentHistory(id).map(row => row.event.tool).filter(tool => tool?.phase === "result");
    expect(archived).toEqual(childResults);
    const fork = await forkSession(id);
    expect(results(listMessages(fork!.id))).toEqual(live);
    appendMessage(id, { id: "next", role: "user", parts: [{ type: "text", text: "Next." }], createdAt: 3 });
    expect(truncateMessagesFrom(id, "next")).toBeDefined();
    initSessionStore(dir);
    expect(results(listMessages(id))).toEqual(live);
  } finally {
    await runtime?.disposeAll();
    rmSync(dir, { recursive: true, force: true });
  }
});

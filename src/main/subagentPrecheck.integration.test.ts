import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { AgentSession, staticSpineSuite } from "@innocenceharness/harness-electron";
import { createMockProvider } from "@innocenceharness/provider-mock";
import { createFsPlugin } from "@innocenceharness/tools-fs";
import { IPC, type PermissionPrecheck, type SubagentLifecycleEvent } from "../shared/ipc";
import { createPermissionActions, type PendingPermissionRegistry } from "./permissionActions";
import { createPluginBoot } from "./pluginBoot/compose";
import { createRuntimeHooks } from "./runtimeHooks";
import { createSession, initSessionStore, sessionSubagentHistoryFile } from "./sessions";
import { stagingBootPaths } from "./staging-paths";

const send = vi.hoisted(() => vi.fn());
vi.mock("./appWindow", () => ({ getMainWindow: () => ({ isDestroyed: () => false, webContents: { send } }) }));
vi.mock("./logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

const paths = stagingBootPaths();
const sources = existsSync(paths.kernelPath) ? ["source", "staged"] : ["source"];

describe.each(sources)("子代理预审联调 (%s)", (source) => {
  it("同轮读取分别允许、拒绝和转人工，仅实况收到预审理由与人工结论", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "subagent-receipts-"));
    const boot = source === "staged" ? await createPluginBoot({ ...paths, userRoot: path.join(root, "plugins") }) : undefined;
    let parent: AgentSession | undefined;
    try {
      send.mockClear();
      initSessionStore(root);
      const { id } = createSession({ workspaceRoot: root });
      const pending: PendingPermissionRegistry = new Map();
      const actions = createPermissionActions(pending, () => root, () => {});
      const hooks = createRuntimeHooks(pending, undefined, undefined, () => root);
      const verdicts: PermissionPrecheck[] = [
        { decision: "allow", reason: "live-allow", cached: true },
        { decision: "deny", reason: "live-deny" },
        { decision: "ask", fallback: "undecided", reason: "live-ask" },
      ];
      const calls = verdicts.map((_, i) => {
        const file = `guide-${i}.md`;
        writeFileSync(path.join(root, file), "Contents", "utf8");
        return { toolName: "Read", args: { path: file } };
      });
      let next = 0;
      const logs = vi.fn();
      const fsPlugin = boot ? await boot.importPlugin("fs") as typeof createFsPlugin : createFsPlugin;
      parent = await AgentSession.create({
        workspaceRoot: root,
        spine: boot?.spine ?? staticSpineSuite(),
        ...(boot ? { scope: boot.createSessionScope() } : {}),
        plugins: [fsPlugin()],
        provider: createMockProvider({ turns: [{ toolCalls: calls }, { text: "Done." }] }),
        permission: {
          mode: "ask",
          classifier: { classify: async () => undefined, classifyDetailed: async () => verdicts[next++] },
          decider: { ask: async (call, signal) => {
            const answer = hooks.askPermission(id, "parent", { requestId: "ask", call, origin: call.origin, signal });
            await actions.respond("ask", "deny", { note: "private-note" });
            return answer;
          } },
        },
        permissionEvent: (event) => hooks.onPermission!(id, "parent", event),
        lifecycle: { emit: hooks.onSubagentLifecycle! },
        logger: logs,
      });
      await parent.spawner.run({
        systemPrompt: "Read only the requested guides.",
        prompt: "Check the three guide files.",
        tools: ["Read"],
        parentScope: { sessionId: id, toolName: "Task", invocationId: "parent-call" },
      });
      const events = send.mock.calls.filter(([channel]) => channel === IPC.subagentLifecycle)
        .map(([, event]) => event as SubagentLifecycleEvent);
      const tools = events.flatMap((event) => event.tool ? [event.tool] : []);
      const started = tools.filter((tool) => tool.phase === "call");
      expect(started).toHaveLength(3);
      expect(new Set(started.map((tool) => tool.invocationId))).toHaveLength(3);
      for (const [i, call] of started.entries()) {
        const result = tools.find((tool) => tool.phase === "result" && tool.invocationId === call.invocationId);
        expect(result?.precheck).toEqual(verdicts[i]);
        expect(result?.permissionSource).toBe(i === 2 ? "deniedNote" : undefined);
      }
      expect(pending.size).toBe(0);
      expect(JSON.stringify(events)).not.toContain("private-note");
      const history = readFileSync(sessionSubagentHistoryFile(id)!, "utf8");
      expect(history).not.toMatch(/private-note|live-allow|live-deny|live-ask|permissionSource|precheck/);
      expect(JSON.stringify(logs.mock.calls)).not.toMatch(/private-note|live-allow|live-deny|live-ask/);
    } finally {
      await parent?.dispose();
      await boot?.dispose();
      rmSync(root, { recursive: true, force: true });
    }
  });
});

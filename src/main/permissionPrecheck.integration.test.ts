import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { DEFAULT_SETTINGS, HarnessRuntime, staticSpineSuite } from "@innocenceharness/harness-electron";
import { createMockProvider } from "@innocenceharness/provider-mock";
import { createFsPlugin } from "@innocenceharness/tools-fs";
import { IPC, type ChatMessage, type ChatToolEvent, type HarnessSettings, type PermissionPrecheck } from "../shared/ipc";
import { createPermissionActions, type PendingPermissionRegistry } from "./permissionActions";
import { createPluginBoot } from "./pluginBoot/compose";
import { createRuntimeHooks } from "./runtimeHooks";
import { stagingBootPaths } from "./staging-paths";

const state = vi.hoisted(() => ({ send: vi.fn(), messages: new Map<string, ChatMessage>() }));
vi.mock("./appWindow", () => ({ getMainWindow: () => ({ isDestroyed: () => false, webContents: { send: state.send } }) }));
vi.mock("./sessions", () => ({
  updateContextUsage: vi.fn(),
  updateMessage: vi.fn((_: string, id: string, update: (message: ChatMessage) => void) => update(state.messages.get(id)!)),
}));
vi.mock("./logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

const paths = stagingBootPaths();
const sources = existsSync(paths.kernelPath) ? ["source", "staged"] : ["source"];

// 真实会话、工具与窗口事件桥，预审及对话模型均使用本地脚本。
describe.each(sources)("permission precheck (%s)", (source) => {
  it("同批重号的两次读取即使结果反序，仍只给拒绝的那次附上人工决定", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "receipt-"));
    const boot = source === "staged" ? await createPluginBoot({ ...paths, userRoot: path.join(root, "plugins") }) : undefined;
    const fsPlugin = boot ? await boot.importPlugin("fs") as typeof createFsPlugin : createFsPlugin;
    const pending: PendingPermissionRegistry = new Map();
    const actions = createPermissionActions(pending, () => root, () => {});
    const hooks = createRuntimeHooks(pending, undefined, undefined, () => root);
    const verdicts: PermissionPrecheck[] = [
      { decision: "allow", reason: "Read requested." },
      { decision: "ask", fallback: "undecided", reason: "Confirm scope." },
    ];
    const note = "仅拒绝第二次读取";
    const provider = createMockProvider({
      turns: [{ toolCalls: ["a.md", "b.md"].map((file) => ({ toolName: "Read", args: { path: file } })) }, { text: "Done." }],
    });
    const calls: string[] = [];
    const results: Parameters<typeof hooks.onTool>[2][] = [];
    let index = 0;
    const runtime = new HarnessRuntime({
      settings: () => ({ ...DEFAULT_SETTINGS, workspaceRoot: root, permissionMode: "ask", permissionClassifier: true }),
      workspaceRootFor: () => root,
      sessionSpine: () => boot?.spine ?? staticSpineSuite(),
      ...(boot ? { sessionScope: () => boot.createSessionScope() } : {}),
      pluginsForSession: () => [fsPlugin()],
      permissionClassifierFor: () => ({ classify: async () => undefined, classifyDetailed: async () => verdicts[index++] }),
      providerFactory: () => ({
        ...provider,
        async *chat(request) {
          for await (const delta of provider.chat(request)) {
            yield delta.type === "toolCall" ? { ...delta, id: "repeated" } : delta;
          }
        },
      }),
      hooks: {
        ...hooks,
        async askPermission(session, message, ask) {
          const answer = hooks.askPermission(session, message, ask);
          await actions.respond(ask.requestId, "deny", { note });
          return answer;
        },
        onTool(session, message, part) {
          if (part.type === "toolCall") {
            calls.push(part.invocationId ?? "");
            return hooks.onTool(session, message, part);
          }
          results.push(part);
          if (results.length === 2) {
            for (const id of [...calls].reverse()) {
              hooks.onTool(session, message, results.find((result) => result.invocationId === id)!);
            }
          }
        },
      },
    });
    try {
      await writeFile(path.join(root, "a.md"), "allowed content", "utf8");
      state.send.mockClear();
      state.messages.set("turn", { id: "turn", role: "assistant", createdAt: 1, parts: [] });
      await runtime.send({ sessionId: "chat", messageId: "turn", taskId: "", routeId: "main", text: "Read both files." });
      expect(new Set(calls).size).toBe(2);
      expect(calls).not.toContain("");
      const live = state.send.mock.calls.flatMap(([channel, event]) =>
        channel === IPC.chatTool && event.part.type === "toolResult" ? [event.part] : []);
      expect(live).toMatchObject([
        { invocationId: calls[1], toolCallId: "repeated", precheck: verdicts[1], permissionSource: "deniedNote" },
        { invocationId: calls[0], toolCallId: "repeated", precheck: verdicts[0], content: expect.stringContaining("allowed content") },
      ]);
      expect(live[0].content.slice(live[0].permissionNoteStart)).toBe(note);
      expect(live[1]).not.toHaveProperty("permissionSource");
      expect(JSON.stringify(state.messages.get("turn"))).not.toContain("precheck");
    } finally {
      await runtime.disposeAll();
      await boot?.dispose();
      state.messages.clear();
      await rm(root, { recursive: true, force: true });
    }
  });

  it("delivers automatic and escalated decisions to their own calls without persisting the reason", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "precheck-"));
    const boot = source === "staged" ? await createPluginBoot({ ...paths, userRoot: path.join(root, "plugins") }) : undefined;
    const fsPlugin = boot ? await boot.importPlugin("fs") as typeof createFsPlugin : createFsPlugin;
    const pending: PendingPermissionRegistry = new Map();
    const actions = createPermissionActions(pending, () => root, () => {});
    const hooks = createRuntimeHooks(pending, undefined, undefined, () => root);
    const config: Pick<HarnessSettings, "permissionClassifier"> = { permissionClassifier: true };
    const verdicts: PermissionPrecheck[] = [
      { decision: "allow", reason: "Read the requested file." },
      { decision: "allow", reason: "Read the requested file.", cached: true },
      { decision: "deny", reason: "Outside the requested scope." },
      { decision: "ask", fallback: "undecided", reason: "The scope is unclear." },
      { decision: "ask", fallback: "timeout" },
      { decision: "ask", fallback: "error" },
    ];
    let index = 0;
    const requests: unknown[] = [];
    const logs = vi.fn();
    const errors: unknown[] = [];
    const note = "本次拒绝附注，下一次不可带出";
    const runtime = new HarnessRuntime({
      settings: () => ({ ...DEFAULT_SETTINGS, ...config, workspaceRoot: root, permissionMode: "ask" }),
      workspaceRootFor: () => root,
      sessionSpine: () => boot?.spine ?? staticSpineSuite(),
      ...(boot ? { sessionScope: () => boot.createSessionScope() } : {}),
      pluginsForSession: () => [fsPlugin()],
      permissionClassifierFor: (settings) => settings.permissionClassifier === true ? {
        classify: async () => undefined,
        classifyDetailed: async (input: unknown) => {
          requests.push(input);
          return verdicts[index++];
        },
      } : undefined,
      providerFactory: () => createMockProvider({
        turns: verdicts.flatMap(() => [
          { toolCalls: [{ toolName: "Read", args: { path: "guide.md" } }] },
          { text: "Done." },
        ]),
      }),
      hooks: {
        ...hooks,
        log: logs,
        onError: (_s, _m, error) => { errors.push(error); },
        async askPermission(session, message, ask) {
          const result = hooks.askPermission(session, message, ask);
          await actions.respond(ask.requestId, "deny", { note });
          return result;
        },
      },
    });
    try {
      await writeFile(path.join(root, "guide.md"), "guide", "utf8");
      for (const [turn, precheck] of verdicts.entries()) {
        state.send.mockClear();
        const messageId = `assistant-${turn}`;
        state.messages.set(messageId, { id: messageId, role: "assistant", createdAt: 1, parts: [] });
        await runtime.send({ sessionId: "chat", messageId, taskId: "", routeId: "main", text: "Read the guide." });
        expect(errors).toEqual([]);
        const asks = state.send.mock.calls.filter(([channel]) => channel === IPC.chatPermission);
        const results = state.send.mock.calls.filter(([channel, event]) => channel === IPC.chatTool && event.part.type === "toolResult");
        expect(results).toHaveLength(1);
        const { part } = results[0][1] as ChatToolEvent;
        expect(part).toMatchObject({ precheck, isError: precheck.decision !== "allow" });
        if (precheck.decision === "ask") {
          expect(asks).toHaveLength(1);
          expect(asks[0][1]).toMatchObject({ messageId, precheck });
          expect(part).toMatchObject({ permissionSource: "deniedNote", content: expect.stringContaining(note) });
        } else {
          expect(asks).toHaveLength(0);
          expect(part).not.toHaveProperty("permissionSource");
        }
        expect(JSON.stringify(state.messages.get(messageId))).not.toContain("precheck");
        expect(pending.size).toBe(0);
      }
      expect(requests).toHaveLength(verdicts.length);
      expect(JSON.stringify(requests)).not.toContain(note);
      const audit = JSON.stringify(logs.mock.calls.filter(([, message]) => message === "permission"));
      expect(audit).not.toEqual("[]");
      expect(audit).not.toContain(note);
      for (const verdict of verdicts) {
        if (verdict.reason) expect(audit).not.toContain(verdict.reason);
      }
    } finally {
      await runtime.disposeAll();
      await boot?.dispose();
      state.messages.clear();
      await rm(root, { recursive: true, force: true });
    }
  });
});

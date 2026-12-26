import { existsSync } from "node:fs";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { DEFAULT_SETTINGS, HarnessRuntime, staticSpineSuite } from "@innocenceharness/harness-electron";
import { createMockProvider } from "@innocenceharness/provider-mock";
import { createFsPlugin } from "@innocenceharness/tools-fs";
import { IPC, type ChatToolEvent, type PermissionRuleKind } from "../shared/ipc";
import { createPermissionActions, type PendingPermissionRegistry } from "./permissionActions";
import { createRuntimeHooks } from "./runtimeHooks";
import { projectRulesPlugin, publishProjectRules } from "./pluginBoot/projectRules";
import { createPluginBoot } from "./pluginBoot/compose";
import { stagingBootPaths } from "./staging-paths";

const send = vi.hoisted(() => vi.fn());
vi.mock("./appWindow", () => ({ getMainWindow: () => ({ isDestroyed: () => false, webContents: { send } }) }));
vi.mock("./sessions", () => ({ updateMessage: vi.fn(), updateContextUsage: vi.fn() }));
vi.mock("./logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

const paths = stagingBootPaths();
const sources = existsSync(paths.kernelPath) ? ["source", "staged"] : ["source"];

// 用真实文件工具、会话和主进程审批链，只替换模型、窗口与聊天历史存储。
describe.each(sources)("project approval integration (%s)", (source) => {
  it.each(["allow", "deny"] as const)("applies %s to one file across live sessions, restart and revocation", async (kind) => {
    const root = await mkdtemp(path.join(os.tmpdir(), "approval-integration-"));
    const other = path.join(root, "other");
    const target = "Docs/Guide.md";
    const rootFor = (id: string) => id === "other" ? other : root;
    const pending: PendingPermissionRegistry = new Map();
    const actions = createPermissionActions(pending, rootFor, publishProjectRules);
    const hooks = createRuntimeHooks(pending, undefined, undefined, rootFor);
    const note = "  请先核对范围。\n再试一次。  ";
    const asked: string[] = [];
    const errors: unknown[] = [];
    const input = { path: target };
    let save: PermissionRuleKind | undefined;
    let seq = 0;
    const boot = source === "staged" ? await createPluginBoot({ ...paths, userRoot: path.join(root, "plugins") }) : undefined;
    const fsPlugin = boot ? await boot.importPlugin("fs") as typeof createFsPlugin : createFsPlugin;
    const runtime = new HarnessRuntime({
      settings: () => ({ ...DEFAULT_SETTINGS, workspaceRoot: root, permissionMode: "ask" }),
      workspaceRootFor: ({ sessionId }) => rootFor(sessionId),
      pluginsForSession: ({ workspaceRoot }) => [fsPlugin(), projectRulesPlugin(workspaceRoot)],
      sessionSpine: () => boot?.spine ?? staticSpineSuite(),
      ...(boot ? { sessionScope: () => boot.createSessionScope() } : {}),
      providerFactory: () => createMockProvider({
        turns: Array.from({ length: 3 }, () => [
          { toolCalls: [{ toolName: "Read", args: input }] },
          { text: "Done." },
        ]).flat(),
      }),
      hooks: {
        ...hooks,
        onError: (_session, _message, error) => { errors.push(error); },
        async askPermission(session, message, ask) {
          asked.push(session);
          const decision = hooks.askPermission(session, message, ask);
          try {
            if (!save) {
              await actions.respond(ask.requestId, "deny");
            } else {
              const preview = await actions.preview(ask.requestId, save);
              if (!preview.ok) throw new Error(preview.reasonCode);
              expect(preview.spec).toBe(`Read(${target})`);
              const result = await actions.respond(ask.requestId, save, {
                save: { token: preview.token }, ...(save === "deny" ? { note } : {}),
              });
              expect(result).toEqual({ ok: true });
            }
          } catch (error) {
            errors.push(error);
            pending.get(ask.requestId)?.finish("deny");
          }
          return decision;
        },
      },
    });
    async function read(sessionId: string, file = target, choice?: PermissionRuleKind) {
      input.path = file;
      save = choice;
      const messageId = `turn-${++seq}`;
      await runtime.send({ sessionId, messageId, taskId: "", routeId: "main", text: "Read the requested file." });
      expect(errors).toEqual([]);
      expect(pending.size).toBe(0);
      const results = send.mock.calls.filter(([channel, payload]) => channel === IPC.chatTool && payload.messageId === messageId
        && payload.part.type === "toolResult").map(([, payload]) => (payload as ChatToolEvent).part);
      expect(results).toHaveLength(1);
      return results[0];
    }
    try {
      send.mockClear();
      for (const project of [root, other]) {
        await mkdir(path.join(project, "Docs"), { recursive: true });
        await writeFile(path.join(project, target), "approved contents", "utf8");
      }
      await read("peer");
      await read("other");
      const confirmed = await read("owner", target, kind);
      expect(confirmed).toMatchObject({
        isError: kind === "deny", permissionSource: kind === "allow" ? "savedAllow" : "savedDenyNote",
      });
      if (confirmed.type !== "toolResult") throw new Error("Expected the corresponding tool result");
      if (kind === "deny") {
        expect(confirmed.content.slice(confirmed.permissionNoteStart)).toBe(note);
      } else {
        expect(confirmed).not.toHaveProperty("permissionNoteStart");
      }
      const receipt = { permissionSource: kind === "allow" ? "projectAllow" : "projectDeny", isError: kind === "deny" };
      expect(await read("peer", path.join(root, target))).toMatchObject(receipt);
      expect(await read("owner", `./${target}`)).toMatchObject(receipt);
      expect(await read("peer", "Docs/Other.md")).toMatchObject({ permissionSource: "denied" });
      expect(await read("other")).toMatchObject({ permissionSource: "denied" });
      expect(asked).toEqual(["peer", "other", "owner", "peer", "other"]);
      await runtime.disposeAll();
      const fresh = await read("reopened");
      expect(fresh).toMatchObject(receipt);
      expect(JSON.stringify(fresh)).not.toContain("请先核对范围");
      const list = await actions.list("peer");
      if (!list.ok) throw new Error(list.reasonCode);
      expect(list.rules).toMatchObject([{ kind, spec: `Read(${target})` }]);
      expect(await actions.revoke("peer", list.rules[0].token)).toEqual({ ok: true });
      expect(await read("reopened")).toMatchObject({ permissionSource: "denied" });
      await runtime.disposeAll();
      expect(await read("restarted")).toMatchObject({ permissionSource: "denied" });
      expect(asked.slice(5)).toEqual(["reopened", "restarted"]);
    } finally {
      await runtime.disposeAll();
      await boot?.dispose();
      await rm(root, { recursive: true, force: true });
    }
  });
});

import fs from "node:fs/promises";
import { existsSync } from "node:fs";
import path from "node:path";
import os from "node:os";
import { expect, it, vi } from "vitest";
import { DEFAULT_SETTINGS, HarnessRuntime, encodeSessionMeta } from "@innocenceharness/harness-electron";
import { createMockProvider } from "@innocenceharness/provider-mock";
import { instructionFactory, instructionInspector } from "./instructionAccess";
import { createPluginBoot, type PluginBoot } from "./compose";
import { stagingBootPaths } from "../staging-paths";
import { createInstructionEvidence } from "../workspaceInstructions/evidence";
import { instructionHistory } from "../workspaceInstructions/history";

const paths = stagingBootPaths();
const withStage = it.skipIf(!existsSync(paths.kernelPath));

withStage("从分发插件核实真实回执，重启后只使用原件，文件夹移走也不重复注入", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "rule-composition-"));
  const boot = await createPluginBoot({ ...paths, userRoot: path.join(root, "plugins") });
  const workspace = path.join(root, "app");
  const file = path.join(root, "turns.jsonl");
  const ref = { sessionId: "session", createdAt: 100, routeId: "main", taskId: "" };
  const captures = vi.fn();
  const errors: string[] = [];
  const evidence = createInstructionEvidence();
  const runtime = new HarnessRuntime({
    settings: () => DEFAULT_SETTINGS, transcriptFileFor: () => file, workspaceRootFor: () => workspace,
    inputRecord: evidence.record, sessionScope: () => boot.createSessionScope(), sessionSpine: () => boot.spine,
    providerFactory: () => createMockProvider({ turns: [{ text: "done" }, { text: "more" }] }),
    pluginsForSession: ctx => {
      const capture = evidence.capture(ref, ctx.workspaceRoot, "bound", ctx.currentMessageId!);
      return [instructionFactory(boot, {
        getWorkspaceRoot: () => ctx.workspaceRoot, isContinuationSession: () => !!ctx.continuation,
        onInstructionsAppended: (part, report) => { captures(report); capture(part, report); },
      })];
    },
    hooks: {
      log() {}, onDelta() {}, onThinking() {}, onTool() {}, onCompleted() {},
      onError: (_id, _messageId, message) => errors.push(message), askPermission: async () => "deny",
    },
  });
  try {
    await fs.mkdir(workspace);
    await fs.mkdir(path.join(root, ".git"));
    await fs.writeFile(file, encodeSessionMeta({ id: "session", title: "Test", createdAt: ref.createdAt }, new Date().toISOString()), "utf8");
    const target = path.join(workspace, "AGENT.md");
    await fs.writeFile(target, "Rule from the nested directory.", "utf8");
    await fs.writeFile(path.join(root, "AGENTS.md"), "A previous parent rule.", "utf8");
    const send = (id: string) => runtime.send({ ...ref, messageId: id, text: "hello" });
    const inspect = await instructionInspector(boot, workspace);
    if (typeof inspect !== "function") throw new Error("Staged inspector unavailable");
    const original = (await inspect(workspace)).report;
    await send("first");
    expect(errors).toEqual([]);
    expect(captures).toHaveBeenCalledExactlyOnceWith(original);
    const saved = { state: "actual", rootKind: "bound", report: original };
    expect(await instructionHistory(ref, file, true)).toEqual(saved);
    await fs.writeFile(target, "Changed.", "utf8");
    expect((await inspect(workspace)).report).not.toEqual(original);
    await send("next");
    await runtime.dispose("session");
    await fs.rename(workspace, workspace + "-prior");
    await send("another");
    expect(errors).toEqual([]);
    expect(captures).toHaveBeenCalledOnce();
    const text = await fs.readFile(file, "utf8");
    expect(text.match(/Rule from the nested directory/g)).toHaveLength(1);
    expect(text).not.toContain("Changed.");
    expect(await instructionHistory(ref, file, true)).toEqual(saved);
  } finally {
    await runtime.disposeAll();
    await boot.dispose();
    await fs.rm(root, { recursive: true, force: true, maxRetries: 3 });
  }
});

it("预览只查询已启用的可信模块，用户覆盖实例不能获得回执端口", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "rules-override-"));
  const user = vi.fn((_options: object) => ({ name: "local", apply() {} }));
  const boot = {
    userRoot: root, importPlugin: vi.fn(async () => user), builtinModule: vi.fn(async () => ({ default: vi.fn() })),
    resolveBuiltinSet: vi.fn(async () => ({ entries: [{ id: "instructions" }] })),
  } as unknown as PluginBoot;
  try {
    await fs.mkdir(path.join(root, "instructions"));
    expect(await instructionInspector(boot, root)).toBe("unavailable");
    expect(boot.importPlugin).not.toHaveBeenCalled();
    await instructionFactory(boot, { getWorkspaceRoot: () => root, onInstructionsAppended: vi.fn() }).apply({} as never);
    expect(user.mock.calls[0][0]).not.toHaveProperty("onInstructionsAppended");
    await fs.rmdir(path.join(root, "instructions"));
    vi.mocked(boot.builtinModule!).mockResolvedValue({ default: vi.fn(), inspectInstructions: vi.fn() });
    expect(await instructionInspector(boot, root)).toBe("unavailable");
    expect(boot.importPlugin).toHaveBeenCalledOnce();
    vi.mocked(boot.resolveBuiltinSet).mockResolvedValueOnce({
      active: [], skipped: [], warnings: [], entries: [{ id: "instructions", name: "instructions", disabled: true }],
    });
    expect(await instructionInspector(boot, root)).toBe("disabled");
  } finally { await fs.rm(root, { recursive: true, force: true }); }
});

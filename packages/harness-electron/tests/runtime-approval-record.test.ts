import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { FsPlugin } from "@innocenceharness/tools-fs";
import { DEFAULT_SETTINGS, HarnessRuntime, staticSpineSuite } from "../src";

it.each([true, false])("可核对的工具来自活动主路由，且调用必须已保存 %s", async (persist) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "recorded-tool-"));
  const matched = vi.fn(() => true);
  const results: boolean[] = [];
  let step = 0;
  const runtime: HarnessRuntime = new HarnessRuntime({
    settings: () => ({ ...DEFAULT_SETTINGS, workspaceRoot: root, permissionMode: "ask", permissionClassifier: false }),
    persistDir: persist ? root : undefined,
    pluginsForSession: () => [FsPlugin], sessionSpine: staticSpineSuite,
    providerFactory: () => ({
      id: "fixture", async *chat() {
        if (step++ === 0) yield { type: "toolCall", id: "sample", toolName: "Write", args: { path: "a.txt", content: "new" } };
        else yield { type: "text", text: "Finished" };
      },
    }),
    hooks: {
      onCompleted() {}, onError() {}, onDelta() {}, onTool() {}, onThinking() {}, log() {},
      async askPermission(id, turnId, { call }) {
        results.push(await runtime.recordedTool(id, "other", call.toolName, matched));
        results.push(await runtime.recordedTool(id, turnId, "Unknown", matched));
        results.push(await runtime.recordedTool(id, turnId, call.toolName, matched));
        if (persist) results.push((await fs.readFile(path.join(root, "s.jsonl"), "utf8")).includes(call.invocationId!));
        return "deny";
      },
    },
  });
  try {
    await runtime.send({ sessionId: "s", taskId: "", routeId: "main", messageId: "turn", text: "Update a file." });
    expect(results).toEqual(persist ? [false, false, true, true] : [false, false, false]);
    expect(matched).toHaveBeenCalledTimes(persist ? 1 : 0);
    expect(await runtime.recordedTool("s", "turn", "Write", matched)).toBe(false);
    expect(await fs.readdir(root)).not.toContain("a.txt");
  } finally {
    await runtime.disposeAll();
    await fs.rm(root, { recursive: true, force: true });
  }
});

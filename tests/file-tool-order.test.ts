import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { Context } from "@innocenceharness/kernel";
import { runLoop } from "@innocenceharness/harness-agent-loop";
import { PermissionEngine } from "@innocenceharness/harness-permissions";
import { textMessage, type HarnessEvent } from "@innocenceharness/harness-session";
import { ToolsPlugin } from "@innocenceharness/harness-tools";
import { createWriteTool, createEditTool } from "@innocenceharness/tools-fs";

it.each([true, false])("同一步新建后连续编辑，逐次审批并复核审批期间的手改 %s", async (manual) => {
  const workspaceRoot = await fs.mkdtemp(path.join(os.tmpdir(), "file-steps-"));
  const kernel = new Context();
  const file = path.join(workspaceRoot, "one");
  const before: string[] = [];
  const events: HarnessEvent[] = [];
  let round = 0;
  try {
    await kernel.plugin(ToolsPlugin);
    kernel.tools.register(createWriteTool());
    kernel.tools.register(createEditTool());
    const permission = new PermissionEngine({
      mode: "ask", workspaceRoot,
      decider: {
        async ask({ toolName }) {
          if (toolName === "Edit") before.push(await fs.readFile(file, "utf8"));
          if (manual && before.length === 2) await fs.writeFile(file, "manual b", "utf8");
          return "allow";
        },
      },
    });
    await runLoop([], textMessage("user", "test"), {
      provider: {
        id: "scripted",
        async *chat() {
          if (++round > 1) {
            yield { type: "text", text: "done" };
            return;
          }
          yield { type: "toolCall", id: "same", toolName: "Write", args: { path: "one", content: "a b" } };
          for (const old_string of ["a", "b"]) {
            yield {
              type: "toolCall", id: "same", toolName: "Edit",
              args: { path: "one", old_string, new_string: old_string.toUpperCase() },
            };
          }
        },
      },
      tools: kernel.tools, workspaceRoot, permission, systemPrompt: "",
      onEvent: event => events.push(event),
    });
    expect(before).toEqual(["a b", "A b"]);
    expect(await fs.readFile(file, "utf8")).toBe(manual ? "manual b" : "A B");
    const results = events.filter(e => e.type === "toolResult");
    expect(results.map(e => e.outcome)).toEqual(["success", "success", manual ? "error" : "success"]);
    expect(new Set(results.map(e => e.invocationId)).size).toBe(3);
  } finally {
    await kernel.fiber.dispose();
    await fs.rm(workspaceRoot, { recursive: true, force: true });
  }
});

import { describe, expect, it, vi } from "vitest";
import { Context } from "@innocenceharness/kernel";
import { PermissionEngine } from "@innocenceharness/harness-permissions";
import type { Provider } from "@innocenceharness/harness-providers";
import { textMessage, type HarnessEvent, type Message } from "@innocenceharness/harness-session";
import { ToolsPlugin, type Tool } from "@innocenceharness/harness-tools";
import { runLoop } from "../src";

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

const tool = (name: string, execute: Tool["execute"]): Tool => ({
  name, description: name, readOnly: name === "Read", sideEffect: name === "Read" ? "none" : "unknown",
  parameters: { type: "object" },
  permissionResource: () => ({ kind: "file", action: name === "Read" ? "read" : "write", scope: "test" }),
  execute,
});

function provider(names: string[]): Provider {
  let first = true;
  return {
    id: "scripted",
    async *chat() {
      if (first) {
        first = false;
        for (const toolName of names) yield { type: "toolCall", id: toolName, toolName, args: {} };
      } else {
        yield { type: "text", text: "Done" };
      }
    },
  };
}

describe("执行前复核权限版本", () => {
  it("批准记录完成到事件发出前换档，迟到的计划事件不能解锁新计划", async () => {
    const kernel = new Context();
    await kernel.plugin(ToolsPlugin);
    const execute = vi.fn(async () => ({ content: "submitted" }));
    const permission = new PermissionEngine({
      mode: "plan", liveSettings: true, decider: { ask: async () => "allow" },
      audit: () => queueMicrotask(() => {
        permission.setMode("ask");
        permission.setMode("plan");
      }),
    });
    const events: HarnessEvent[] = [];
    try {
      kernel.tools.register({
        ...tool("plan_submit", execute), readOnly: true, sideEffect: "none",
        permissionResource: () => ({ kind: "plan", scope: "session", action: "submit" }),
      });
      await runLoop([], textMessage("user", "Go"), {
        tools: kernel.tools, provider: provider(["plan_submit"]), permission, systemPrompt: "", workspaceRoot: "/tmp",
        onEvent: (event) => {
          events.push(event);
          if (event.type === "permission" && event.resolution.via === "ask" &&
              event.resolution.decision === "allow") permission.approvePlan();
        },
      });
      expect(execute).not.toHaveBeenCalled();
      expect(permission.isPlanApproved()).toBe(false);
      expect(events.find((event) => event.type === "permission")?.resolution)
        .toMatchObject({ via: "permissionChanged", decision: "deny" });
    } finally {
      await kernel.fiber.dispose();
    }
  });

  it.each(["stricter", "roundTrip", "unchanged"])("独占写工具已批准但仍等待并发读工具，切换权限 %s", async (mode) => {
    const kernel = new Context();
    await kernel.plugin(ToolsPlugin);
    const waiting = deferred();
    const granted = deferred();
    const read = vi.fn(async () => { await waiting.promise; return { content: "read" }; });
    const write = vi.fn(async () => ({ content: "written" }));
    const permission = new PermissionEngine({ mode: "auto", decider: { ask: async () => "deny" } });
    kernel.tools.register(tool("Read", read));
    kernel.tools.register(tool("Write", write));
    const history: Message[] = [];
    const events: HarnessEvent[] = [];
    try {
      const run = runLoop(history, textMessage("user", "go"), {
        tools: kernel.tools, provider: provider(["Read", "Write"]), permission, systemPrompt: "", workspaceRoot: "/tmp",
        onEvent: (event) => {
          events.push(event);
          if (event.type === "permission" && event.toolName === "Write" && event.resolution.decision !== "deny") granted.resolve();
        },
      });
      await Promise.race([granted.promise, run]);
      expect(read).toHaveBeenCalledOnce();
      expect(write).not.toHaveBeenCalled();
      permission.setMode(mode === "unchanged" ? "auto" : "plan");
      if (mode === "roundTrip") permission.setMode("auto");
      waiting.resolve();
      const result = await run;
      expect(result.finalText).toBe("Done");
      expect(result.aborted).toBe(false);
      expect(write).toHaveBeenCalledTimes(mode === "unchanged" ? 1 : 0);
      expect(events.filter((event) => event.type === "toolResult")).toMatchObject([
        { toolCallId: "Read", content: "read", outcome: "success" },
        mode === "unchanged" ? { toolCallId: "Write", content: "written", outcome: "success" }
          : { toolCallId: "Write", content: "Permission denied: permissionChanged", outcome: "error" },
      ]);
      expect(history[2]!.parts[1]).toMatchObject({ content: mode === "unchanged" ? "written" : "Permission denied: permissionChanged" });
    } finally {
      waiting.resolve();
      await kernel.fiber.dispose();
    }
  });

  it("异步中间件等待时换档，实际工具体不能使用先前批准", async () => {
    const kernel = new Context();
    await kernel.plugin(ToolsPlugin);
    const write = vi.fn(async () => ({ content: "written" }));
    const permission = new PermissionEngine({ mode: "auto", decider: { ask: async () => "deny" } });
    const events: HarnessEvent[] = [];
    try {
      kernel.tools.register(tool("Write", write));
      kernel.tools.registerMiddleware({ name: "gate", async execute(_call, next) {
        await Promise.resolve();
        permission.setMode("plan");
        return next();
      } });
      const result = await runLoop([], textMessage("user", "go"), {
        tools: kernel.tools, provider: provider(["Write"]), permission, systemPrompt: "", workspaceRoot: "/tmp",
        onEvent: (event) => events.push(event),
      });
      expect(write).not.toHaveBeenCalled();
      expect(result.finalText).toBe("Done");
      expect(events).toContainEqual(expect.objectContaining({
        type: "toolResult", content: "Permission denied: permissionChanged", outcome: "error",
      }));
    } finally {
      await kernel.fiber.dispose();
    }
  });
});

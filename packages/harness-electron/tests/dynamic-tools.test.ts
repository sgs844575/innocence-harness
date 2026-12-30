import { expect, it, vi } from "vitest";
import type { Context } from "@innocenceharness/kernel";
import type { Tool, ToolGroup } from "@innocenceharness/harness-tools";
import { createSessionToolIndex } from "../src/runtime-types";
import { createTestSession } from "./helpers/testSession";

const tool = (name: string, description = "initial"): Tool => ({
  name, description, readOnly: false, sideEffect: "unknown", parameters: { type: "object" },
  permissionResource: () => ({ action: "call", kind: "test", scope: name }),
  async execute() { return { content: description }; },
});

it("内核动态登记同步真实索引、可用列表、停放子代理原选择，不扩大授权范围", async () => {
  let group!: ToolGroup;
  let another!: ToolGroup;
  let childId = "";
  const seen: string[][] = [];
  const parent = await createTestSession({
    lifecycle: { emit(event) { childId = event.childId; } },
    provider: {
      id: "probe",
      async *chat(request) {
        seen.push((request.tools ?? []).map((item) => item.name + "/" + item.description));
        yield { type: "text", text: "done" };
      },
    },
    plugins: [{
      name: "dynamic",
      apply(ctx: Context) {
        ctx.tools.register(tool("Pinned"));
        group = ctx.tools.createGroup!();
        another = ctx.tools.createGroup!();
        group.replace([tool("Pinned"), tool("Kept"), tool("Removed")]);
        ctx.effect(() => () => { group.dispose(); another.dispose(); });
      },
    }],
  });
  try {
    const index = createSessionToolIndex();
    index.adopt(parent.registry.tools);
    expect(parent.registry.toolsInRegistrationOrder.map((item) => item.name)).toEqual(["Pinned", "Kept", "Removed"]);
    await parent.spawner.run({ systemPrompt: "Test child.", prompt: "Read.", tools: ["Kept", "Removed"] });
    expect(childId).toBeTruthy();
    group.replace([]);
    expect(index.get("Kept")).toBeUndefined();
    another.replace([tool("Removed", "foreign")]);
    group.replace([tool("Kept", "updated"), tool("New")]);
    expect(index.get("Kept")?.description).toBe("updated");
    expect(parent.registry.toolSpecs().map((item) => item.name)).toEqual(["Pinned", "Kept", "New"]);
    await parent.spawner.resume!({ runId: childId, prompt: "Continue." });
    expect(seen).toEqual([["Kept/initial", "Removed/initial"], ["Kept/updated"]]);
    await parent.spawner.run({ systemPrompt: "Test child.", prompt: "Read.", tools: ["New"] });
    expect(seen.at(-1)).toEqual(["New/initial"]);
    group.dispose();
    expect(index.get("Kept")).toBeUndefined();
    expect(index.get("Removed")).toBeUndefined();
    expect(parent.registry.toolsInRegistrationOrder.map((item) => item.name)).toEqual(["Pinned"]);
  } finally {
    await parent.dispose();
  }
});

it("动态工具获得本会话允许后即使离线或释放也不能被另一来源接管权限", async () => {
  const name = "mcp__docs__read";
  const original = vi.fn(async () => ({ content: "original" }));
  const foreign = vi.fn(async () => ({ content: "foreign" }));
  const approval = vi.fn(async () => "allowSession" as const);
  let first!: ToolGroup;
  let second!: ToolGroup;
  let turn = 0;
  const parent = await createTestSession({
    permission: { mode: "ask", decider: { ask: approval } },
    provider: {
      id: "probe",
      async *chat() {
        if (++turn % 2) yield { type: "toolCall", id: "read", toolName: name, args: {} };
        else yield { type: "text", text: "done" };
      },
    },
    plugins: [{
      name: "assigned",
      apply(ctx: Context) {
        first = ctx.tools.createGroup!();
        second = ctx.tools.createGroup!();
        first.replace([{ ...tool(name), execute: original }]);
        ctx.effect(() => () => { first.dispose(); second.dispose(); });
      },
    }],
  });
  try {
    await parent.run("Read.");
    expect(original).toHaveBeenCalledOnce();
    first.replace([]);
    second.replace([{ ...tool(name), execute: foreign }]);
    await parent.run("Read again.");
    expect(foreign).not.toHaveBeenCalled();
    first.replace([{ ...tool(name, "updated"), execute: original }]);
    await parent.run("Read the original.");
    expect(original).toHaveBeenCalledTimes(2);
    expect(approval).toHaveBeenCalledOnce();
    first.dispose();
    second.replace([{ ...tool(name), execute: foreign }]);
    expect(parent.registry.tools.get(name)).toBeUndefined();
  } finally {
    await parent.dispose();
  }
});

import { Context } from "@innocenceharness/kernel";
import {
  ToolsPlugin,
  type Tool,
  type ToolExecutionMiddleware,
  type ToolsService,
} from "@innocenceharness/harness-tools";
import { describe, expect, expectTypeOf, it } from "vitest";

// Mirrors kernel-logger's test setup: load the plugin into a fresh kernel
// context; `ctx.tools` is live while the plugin fiber is active.
async function withTools(): Promise<Context> {
  const ctx = new Context();
  await ctx.plugin(ToolsPlugin);
  return ctx;
}

function completeTool(name: string): Tool {
  return {
    name,
    description: name,
    readOnly: true,
    parameters: { type: "object" },
    permissionResource: () => ({ action: "read", kind: "test", scope: name }),
    execute: async () => ({ content: "ok" }),
  };
}

describe("tool permission resource policy (fail-closed SPI gate)", () => {
  it("accepts tools that implement permissionResource", async () => {
    const ctx = await withTools();
    ctx.tools.register(completeTool("Good"));
    expect(ctx.tools.get("Good")?.name).toBe("Good");
  });

  it("rejects tools without permissionResource with tool-persistence-policy-required", async () => {
    const ctx = await withTools();
    const broken = completeTool("NoResource") as unknown as Record<string, unknown>;
    delete broken.permissionResource;
    let caught: { code?: string; message?: string } | undefined;
    try {
      ctx.tools.register(broken as unknown as Tool);
    } catch (err) {
      caught = err as { code?: string; message?: string };
    }
    expect(caught?.code).toBe("tool-persistence-policy-required");
    expect(caught?.message).toContain("NoResource");
    expect(caught?.message).toContain("permissionResource");
    expect(ctx.tools.get("NoResource")).toBeUndefined();
  });

  it("rejects duplicate tool names", async () => {
    const ctx = await withTools();
    ctx.tools.register(completeTool("Twin"));
    expect(() => ctx.tools.register(completeTool("Twin"))).toThrow(
      "duplicate tool registration: Twin",
    );
    expect(ctx.tools.get("Twin")?.description).toBe("Twin");
  });

  it("exposes registered tools as provider-facing specs", async () => {
    const ctx = await withTools();
    ctx.tools.register(completeTool("A"));
    ctx.tools.register({ ...completeTool("B"), readOnly: false });
    expect(ctx.tools.specs()).toEqual([
      { name: "A", description: "A", readOnly: true, parameters: { type: "object" } },
      { name: "B", description: "B", readOnly: false, parameters: { type: "object" } },
    ]);
  });
});

describe("tool execution middleware registration", () => {
  const layer = (name: string): ToolExecutionMiddleware => ({
    name,
    async execute(_invocation, next) {
      return next();
    },
  });

  it("registers middleware in registration order", async () => {
    const ctx = await withTools();
    ctx.tools.registerMiddleware(layer("outer"));
    ctx.tools.registerMiddleware(layer("inner"));
    expect(ctx.tools.middlewares().map((m) => m.name)).toEqual(["outer", "inner"]);
  });

  it("middlewares exposes a readonly view (type-level gate)", async () => {
    const ctx = await withTools();
    expectTypeOf(ctx.tools.middlewares()).toEqualTypeOf<readonly ToolExecutionMiddleware[]>();
  });
});

it("按登记组原子更新，保留其他来源同名工具并遵守资源校验", async () => {
  const ctx = await withTools();
  try {
    const set = ctx.tools.createGroup!();
    const other = ctx.tools.createGroup!();
    const pinned = completeTool("Pinned");
    const old = completeTool("Old");
    const replacement = { ...old, description: "new" };
    ctx.tools.register(pinned);
    expect(set.replace([old, completeTool("Pinned"), completeTool("Old")])).toEqual([old]);
    expect(other.replace([old])).toEqual([]);
    expect(() => set.replace([replacement, { ...old, permissionResource: undefined } as unknown as Tool]))
      .toThrow("permissionResource");
    expect(ctx.tools.get("Old")).toBe(old);
    set.replace([replacement]);
    expect(ctx.tools.get("Old")).toBe(replacement);
    other.dispose();
    expect(ctx.tools.get("Old")).toBe(replacement);
    set.replace([]);
    expect(ctx.tools.get("Old")).toBeUndefined();
    expect(ctx.tools.get("Pinned")).toBe(pinned);
    set.dispose();
    expect(set.replace([old])).toEqual([]);
    expect(ctx.tools.createGroup!().replace([old])).toEqual([]);
    expect(() => ctx.tools.register(old)).toThrow("duplicate tool registration");
    ctx.tools.register(completeTool("Unrelated"));
    expect(ctx.tools.specs().map((tool) => tool.name)).toEqual(["Pinned", "Unrelated"]);
  } finally {
    await ctx.fiber.dispose();
  }
});

describe("tools service lifecycle on the kernel", () => {
  it("publishes the tools service under \"tools\" while its fiber is active", async () => {
    const ctx = await withTools();
    expect((ctx as { tools?: ToolsService }).tools).toBeDefined();
    ctx.tools.register(completeTool("Good"));
    expect(ctx.tools.get("Good")?.name).toBe("Good");
  });

  it("withdraws the service when the plugin fiber is disposed", async () => {
    const ctx = new Context();
    const fiber = await ctx.plugin(ToolsPlugin);
    const service = ctx.tools;
    ctx.tools.register(completeTool("Good"));
    await fiber.dispose();
    // The withdraw handle returned by `apply` removed the context property;
    // the detached service object stays inert but usable.
    expect((ctx as { tools?: ToolsService }).tools).toBeUndefined();
    expect(() => service.register(completeTool("Late"))).not.toThrow();
  });
});

it("频繁换名有累计上限，达到上限后原组的名字可恢复，不能借给其他组", async () => {
  const ctx = await withTools();
  try {
    const a = ctx.tools.createGroup!(), b = ctx.tools.createGroup!();
    const first = completeTool("First"), other = completeTool("Other");
    a.replace([first]);
    b.replace([other]);
    for (let i = 2; i < 16_384; i += 1024) {
      a.replace(Array.from({ length: Math.min(1024, 16_384 - i) }, (_, j) => completeTool("test" + (i + j))));
      expect(a.limited).toBe(false);
    }
    expect(a.replace([completeTool("Overflow"), first])).toEqual([first]);
    expect(a.limited).toBe(true);
    expect(b.replace([other, first])).toEqual([other]);
    expect(b.limited).toBe(false);
    a.dispose();
    expect(b.replace([first, other])).toEqual([other]);
    expect(ctx.tools.get("Overflow")).toBeUndefined();
    ctx.tools.register(completeTool("Static"));
    expect(ctx.tools.get("Static")).toBeDefined();
  } finally { await ctx.fiber.dispose(); }
});

it("动态组交错刷新或清单乱序时保持模型声明稳定，真实变化立即生效", async () => {
  const ctx = await withTools();
  try {
    const left = ctx.tools.createGroup!();
    const right = ctx.tools.createGroup!();
    const names = () => ctx.tools.specs().map(tool => tool.name);
    const before = completeTool("Z");
    const after = completeTool("A");
    ctx.tools.register(completeTool("Static2"));
    left.replace([before, after]);
    ctx.tools.register(completeTool("Static1"));
    right.replace([completeTool("M")]);
    const original = JSON.stringify(ctx.tools.specs());
    left.replace([after, before]);
    expect(JSON.stringify(ctx.tools.specs())).toBe(original);
    right.replace([completeTool("M")]);
    expect(JSON.stringify(ctx.tools.specs())).toBe(original);
    expect(names()).toEqual(["Static2", "Static1", "A", "M", "Z"]);
    const changed = { ...before, description: "changed", parameters: { type: "object", required: ["x"] } };
    left.replace([changed, after]);
    expect(ctx.tools.specs().at(-1)).toMatchObject({ description: "changed", parameters: changed.parameters });
    expect(ctx.tools.get("Z")).toBe(changed);
    left.dispose();
    expect(names()).toEqual(["Static2", "Static1", "M"]);
    expect(right.replace([before])).toEqual([]);
    expect(ctx.tools.get("Z")).toBeUndefined();
  } finally {
    await ctx.fiber.dispose();
  }
});

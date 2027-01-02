import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import type { Tool } from "@innocenceharness/harness-tools";
import { createFileWriteHost } from "../fileWritesHost";
import { stagingBootPaths } from "../staging-paths";
import { createSessionComposition } from "./sessionComposition";

function barrier() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => { release = resolve; });
  return { promise, release };
}

it.skipIf(!existsSync(stagingBootPaths().kernelPath))("真实装配的两次文件工具调用共用占用表，只有实际写入者被观察", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "file-writes-"));
  const file = path.join(root, "sample.txt");
  const entered = barrier(), allow = barrier();
  const host = createFileWriteHost({
    session: id => ({ id, title: "Review", createdAt: 1, messages: [] }),
    archived: () => false, workspace: () => root, canNavigate: () => true,
    runs: () => [], history: () => [], changed: vi.fn(),
  });
  const observe = vi.fn(async () => { entered.release(); await allow.promise; });
  const composition = createSessionComposition({
    resolvePaths: stagingBootPaths, getWorkspaceRoot: () => root,
    getUserPluginRoot: () => path.join(root, "empty"), enableHmrWatcher: false, log: vi.fn(),
    bindWriteActivity: host.bind, writeLeases: host.writeLeases, observeWrite: observe,
  });
  const release: (() => unknown)[] = [];
  async function tools(sessionId: string) {
    const identity = { sessionId, routeId: "main" };
    const plugins = await composition.composePlugins(root, undefined, undefined, identity);
    const entry = plugins.find(plugin => plugin.name === "fs");
    const factory = entry && "plugin" in entry ? entry.plugin : undefined;
    expect(factory?.name).toBe("factory:fs");
    const registry = new Map<string, Tool>();
    const stop = await factory!.apply({ tools: { register: (tool: Tool) => registry.set(tool.name, tool) } } as never);
    if (typeof stop === "function") release.push(stop);
    return async (toolName: string, invocationId: string, args: Record<string, unknown>) => {
      const tool = registry.get(toolName)!;
      const context = { scope: { ...identity, toolName, invocationId }, workspaceRoot: root, signal: new AbortController().signal, log: vi.fn() };
      await tool.permissionResource(args, context);
      return tool.execute(args, context);
    };
  }

  try {
    await writeFile(file, "old", "utf8");
    const first = await tools("first"), second = await tools("second");
    await second("Read", "read", { path: file });
    expect(host.snapshot().records).toEqual([]);
    const writing = first("Write", "write", { path: "sample.txt", content: "new" });
    await Promise.race([entered.promise, writing.then(() => { throw new Error("Missing write observation"); })]);
    expect(host.writeLeases.size).toBeGreaterThan(0);
    const denied = await second("Edit", "edit", { path: file, old_string: "old", new_string: "other" });
    expect(denied.isError).toBe(true);
    expect(denied.content).toMatch(/^File in use\./);
    expect(host.snapshot().records).toMatchObject([
      { kind: "writing", relative: "sample.txt", actor: { invocationId: "write", sessionId: "first" } },
      { kind: "busy", relative: "sample.txt", actor: { invocationId: "edit", sessionId: "second" }, owner: { invocationId: "write" } },
    ]);
    expect(await readFile(file, "utf8")).toBe("old");
    allow.release();
    expect((await writing).isError).toBeFalsy();
    expect(host.writeLeases.size).toBe(0);
    const stale = await second("Write", "stale", { path: file, content: "other" });
    expect(stale.content).toMatch(/^File changed\./);
    expect(host.snapshot().records.map(row => row.kind)).toEqual(["busy", "changed"]);
    expect(await readFile(file, "utf8")).toBe("new");
    expect(observe).toHaveBeenCalledOnce();
    await second("Read", "again", { path: file });
    expect((await second("Write", "next", { path: file, content: "fresh" })).isError).toBeFalsy();
    expect(await readFile(file, "utf8")).toBe("fresh");
    expect(host.writeLeases.size).toBe(0);
  } finally {
    allow.release();
    for (const stop of release) await stop();
    await composition.disposePluginBoot();
    host.dispose();
    await rm(root, { recursive: true, force: true });
  }
});

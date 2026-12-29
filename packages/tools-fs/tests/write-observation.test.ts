import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Context } from "@innocenceharness/kernel";
import { createExecutionScope, ToolsPlugin, type ToolContext } from "@innocenceharness/harness-tools";
import { createEditTool, createFsPlugin, createWriteTool, type FsPluginConfig } from "../src";

let root: string;
beforeEach(async () => { root = await fs.mkdtemp(path.join(os.tmpdir(), "write-observer-")); });
afterEach(async () => { await fs.rm(root, { recursive: true, force: true }); });

function context(tool: string): ToolContext {
  return {
    workspaceRoot: root, signal: new AbortController().signal, log: () => {},
    scope: createExecutionScope(tool, undefined, { sessionId: "session", routeId: "main" }),
  };
}

describe("文件写入观察", () => {
  it("工厂在真实写入前后通知宿主，传递最终替换结果和本次执行身份", async () => {
    const before: Array<string | null> = [];
    const after: string[] = [];
    const observeWrite = vi.fn<NonNullable<FsPluginConfig["observeWrite"]>>(async ({ target }) => {
      before.push(await fs.readFile(target, "utf8").catch(() => null));
      return async (success) => { if (success) after.push(await fs.readFile(target, "utf8")); };
    });
    const kernel = new Context();
    await kernel.plugin(ToolsPlugin);
    await kernel.plugin(createFsPlugin({ observeWrite }));
    const write = context("Write");
    const edit = context("Edit");
    const file = "nested/item.txt";
    const start = "first\r\nline\r\n";
    const end = "first\r\nsecond\r\nlast\r\n";
    const result = await kernel.tools.get("Write")!.execute({ path: file, content: start }, write);
    const changed = await kernel.tools.get("Edit")!.execute({
      path: file, old_string: "line", new_string: "second\nlast",
    }, edit);
    expect(result.isError || changed.isError).toBeFalsy();
    expect(before).toEqual([null, start]);
    expect(after).toEqual([start, end]);
    expect(observeWrite.mock.calls.map(([input]) => input)).toEqual([
      { source: "write", target: path.join(root, file), content: start, workspaceRoot: root, scope: write.scope },
      { source: "edit", target: path.join(root, file), content: end, previous: start, workspaceRoot: root, scope: edit.scope },
    ]);
  });

  it("匹配失败不启动观察，写入失败明确结束且保留原工具错误", async () => {
    const finish = vi.fn();
    const observeWrite = vi.fn(async () => finish);
    await fs.writeFile(path.join(root, "a"), "before", "utf8");
    const failed = await createEditTool(undefined, { observeWrite }).execute(
      { path: "a", old_string: "missing", new_string: "after" }, context("Edit"),
    );
    expect(failed.isError).toBe(true);
    expect(observeWrite).not.toHaveBeenCalled();
    const rejected = await createWriteTool({ observeWrite }).execute({ path: ".", content: "data" }, context("Write"));
    expect(rejected.isError).toBe(true);
    expect(finish).toHaveBeenCalledExactlyOnceWith(false);
  });

  it.each(["before", "after"])("观察端在 %s 抛错不改变工具结果，不把错误传入模型", async (phase) => {
    const tool = createWriteTool({
      async observeWrite() {
        if (phase === "before") throw new Error("private-error");
        return async () => { throw new Error("private-error"); };
      },
    });
    const result = await tool.execute({ path: "ok.txt", content: phase }, context("Write"));
    expect(result.isError).toBeFalsy();
    expect(result.content).not.toContain("private-error");
    expect(await fs.readFile(path.join(root, "ok.txt"), "utf8")).toBe(phase);
  });
});

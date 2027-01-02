import { expect, it, vi } from "vitest";
import { WritePreventedError, type Tool, type ToolResult } from "@innocenceharness/harness-tools";
import { createTaskCaptureMiddleware } from "../src";
import { fakeTaskRuntime, fakeWriteTool, testTaskScope, TEST_WORKSPACE_ROOT, toolLookup } from "./helpers";

const path = "src/main.ts";
const changed = "File changed. No changes written.";
const busy = "File in use. No changes written.";

function setup() {
  const task = fakeTaskRuntime({ files: { [path]: "initial" } });
  const tool: Tool = fakeWriteTool(task);
  const scope = testTaskScope("Write");
  const invocation = {
    scope, invocationId: scope.invocationId, toolName: "Write", args: { path, content: "new" },
    signal: new AbortController().signal,
  };
  const middleware = createTaskCaptureMiddleware({ port: task, workspaceRoot: TEST_WORKSPACE_ROOT, lookupTool: toolLookup([tool]) });
  const run = (next: () => Promise<ToolResult>) => middleware.execute(invocation, next);
  return { task, tool, run };
}

it("资源二次核对拒绝过期写入时返回明确回执并释放任务租约", async () => {
  const { task, tool, run } = setup();
  tool.permissionResource = () => { throw new WritePreventedError(changed); };
  const next = vi.fn(async () => ({ content: "should not run" }));
  expect(await run(next)).toEqual({ isError: true, writePrevented: true, content: changed });
  expect(next).not.toHaveBeenCalled();
  expect(task.calls).not.toContain("captureBefore");
  expect(task.events).toEqual([]);
  expect(task.openContexts).toBe(0);
});

it("其他资源错误不能仅凭相似文案转换成已阻止写入", async () => {
  const { task, tool, run } = setup();
  tool.permissionResource = () => { throw new Error(changed); };
  await expect(run(async () => ({ content: "not run" }))).rejects.toThrow(changed);
  expect(task.openContexts).toBe(0);
});

it.each([busy, changed])("未写入的调用不得认领另一写入者的同路径变更：%s", async (content) => {
  const { task, run } = setup();
  const result = await run(async () => {
    task.writeFile(path, "other writer");
    return { content, isError: true, writePrevented: true };
  });
  expect(result).toMatchObject({ content, isError: true, writePrevented: true });
  expect(task.events).toEqual([{ type: "attributionConflict", paths: [path] }]);
  expect(task.openContexts).toBe(0);
  expect(task.status).toBe("paused");
});

it("未写入时保留未知来源的归属处理，重复通知只登记一次", async () => {
  const { task, run } = setup();
  task.setObservedChanges([path, "other", path].map((file) => ({
    path: file, beforeHash: null, afterHash: "current", source: "unknown" as const,
  })));
  await run(async () => {
    task.writeFile(path, "during capture");
    return { content: changed, isError: true, writePrevented: true };
  });
  expect(task.events).toEqual([
    { type: "attributionConflict", paths: [path] },
    { type: "attributionPending", paths: ["other"] },
  ]);
});

it.each(["error", "throw", "success"])("普通失败、异常或成功仍记录实际效果：%s", async (mode) => {
  const { task, run } = setup();
  const result = run(async () => {
    task.writeFile(path, "real write");
    if (mode === "throw") throw new Error("late failure");
    return mode === "error" ? { content: changed, isError: true } : { content: "ok", writePrevented: true };
  });
  if (mode === "throw") await expect(result).rejects.toThrow("late failure");
  else await result;
  expect(task.changeEvents).toMatchObject([{ type: "changeRecorded", path, source: "declared" }]);
});

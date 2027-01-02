import fs from "node:fs/promises";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { Context } from "@innocenceharness/kernel";
import { createExecutionScope, ToolsPlugin, isWritePreventedError, type ExecutionScope, type ExecutionScopeIdentity } from "@innocenceharness/harness-tools";
import {
  createEditTool, createFsPlugin, createReadFileRegistry, createReadTool, createWriteTool, readContextKey,
  type FileWriteActivity, type FsPluginConfig,
} from "../src";
import { readSignature } from "../src/read-state";
import { fixture } from "./path-fixture";

const busy = "File in use. No changes written.";
const changed = "File changed. No changes written.";
const input = { path: "src/item", content: "written", old_string: "first", new_string: "edited" };
const before = "first\nowner=A";
const other = "first\nowner=B";

async function instance(root: string, config: FsPluginConfig = {}) {
  const ctx = new Context();
  await ctx.plugin(ToolsPlugin);
  await ctx.plugin(createFsPlugin(config));
  const prepare = (name: string, identity: ExecutionScopeIdentity = {}, target = input.path, stop = new AbortController()) => {
    const scope = createExecutionScope(name, undefined, { sessionId: "s", routeId: "main", ...identity });
    const context = { scope, workspaceRoot: root, signal: stop.signal, log() {} };
    const tool = ctx.tools.get(name)!;
    const args = { ...input, path: target };
    return {
      scope, stop,
      permission: () => tool.permissionResource(args, context),
      execute: () => tool.execute(args, context),
    };
  };
  return { prepare, run: (name: string, identity?: ExecutionScopeIdentity, target?: string) => prepare(name, identity, target).execute() };
}

function deferred() {
  let resolve!: () => void;
  const ready = new Promise<void>((accept) => { resolve = accept; });
  return { ready, resolve };
}

it.each(["Edit", "Write"])("%s 拒绝审批前已变化的版本，即使长度、时间和待改片段相同", async (name) => {
  const { root, folder } = await fixture();
  const file = path.join(folder, "item");
  const observer = vi.fn();
  const events: FileWriteActivity[] = [];
  const a = await instance(root, { observeWrite: observer, writeActivity: (event) => events.push(event) });
  await fs.writeFile(file, before);
  await fs.utimes(file, 1700000000, 1700000000);
  await a.run("Read");
  const initial = await fs.stat(file);
  await fs.writeFile(file, other);
  await fs.utimes(file, 1700000000, 1700000000);
  expect((await fs.stat(file)).mtimeMs).toBe(initial.mtimeMs);
  const op = a.prepare(name, {}, file);
  await op.permission();
  expect(events).toEqual([]);
  expect(await op.execute()).toMatchObject({ isError: true, content: expect.stringContaining(changed) });
  expect(events).toEqual([{ kind: "changed", relative: input.path, scope: op.scope }]);
  expect(observer).not.toHaveBeenCalled();
  expect(await fs.readFile(file, "utf8")).toBe(other);
  expect((await a.run(name)).isError).toBe(true);
  await a.run("Read");
  expect((await a.run(name)).isError).toBeFalsy();
  expect((await a.run("Write")).isError).toBeFalsy();
  expect(await fs.readFile(file, "utf8")).toBe(input.content);
});

it.each(["Edit", "Write"])("%s 绝对路径与相对路径命中同一写入，竞争失败不启动观察", async (firstTool) => {
  const { root, outside, folder } = await fixture();
  const file = path.join(folder, "item");
  await fs.writeFile(file, before);
  const started = deferred(), release = deferred();
  const events: FileWriteActivity[] = [];
  const writeActivity = (event: FileWriteActivity) => { events.push(event); };
  const hold = await instance(root, { writeActivity, observeWrite: async () => { started.resolve(); await release.ready; } });
  const observer = vi.fn();
  const sibling = await instance(root, { writeActivity, observeWrite: observer });
  const first = hold.prepare(firstTool, { parentInvocationId: "worker", sessionId: "parent" });
  await first.permission();
  expect(events).toEqual([]);
  const pending = first.execute();
  await started.ready;
  try {
    const second = sibling.prepare(firstTool === "Edit" ? "Write" : "Edit", { sessionId: "other", taskId: "task" }, file);
    await second.permission();
    const result = await second.execute();
    expect(result.isError).toBe(true);
    expect(result.writePrevented).toBe(true);
    expect(result.content.startsWith(busy)).toBe(true);
    expect(observer).not.toHaveBeenCalled();
    expect(events).toEqual([
      { kind: "writing", relative: input.path, scope: first.scope },
      { kind: "busy", relative: input.path, scope: second.scope, owner: first.scope },
    ]);
    expect(events[1]!.owner).toBe(first.scope);
    expect(await fs.readFile(file, "utf8")).toBe(before);
    const otherTree = await instance(outside);
    expect((await otherTree.run("Write")).isError).toBeFalsy();
    expect((await sibling.run("Write", {}, "different/item")).isError).toBeFalsy();
  } finally { release.resolve(); }
  expect((await pending).isError).toBeFalsy();
  expect(events.at(-1)).toEqual({ kind: "released", relative: input.path, scope: first.scope });
  expect((await sibling.run("Write", { sessionId: "other", taskId: "task" })).content.startsWith(changed)).toBe(true);
  expect((await sibling.run("Read", { sessionId: "other", taskId: "task" })).isError).toBeFalsy();
  expect((await sibling.run("Write", { sessionId: "other", taskId: "task" })).isError).toBeFalsy();
});

it("停止请求不会提前放开写入，失败和通知端异常均不遗留占用", async () => {
  const { root, folder } = await fixture();
  const file = path.join(folder, "item");
  await fs.writeFile(file, before);
  const writeLeases = new Map<string, ExecutionScope>();
  const started = deferred(), release = deferred();
  const finish = vi.fn();
  const a = await instance(root, {
    writeLeases,
    writeActivity: () => { throw new Error("isolated notification"); },
    observeWrite: async () => { started.resolve(); await release.ready; return finish; },
  });
  const b = await instance(root, { writeLeases });
  const operation = a.prepare("Write");
  const pending = expect(operation.execute()).rejects.toMatchObject({ name: "AbortError" });
  await started.ready;
  operation.stop.abort();
  try {
    expect(writeLeases.size).toBe(1);
    expect((await b.run("Edit")).content.startsWith(busy)).toBe(true);
  } finally { release.resolve(); }
  await pending;
  expect(finish).toHaveBeenCalledExactlyOnceWith(false);
  expect(writeLeases.size).toBe(0);
  expect(await fs.readFile(file, "utf8")).toBe(before);
  await b.run("Read");
  expect((await b.run("Edit")).isError).toBeFalsy();
});

it("只放开当前调用仍持有的目标，迟到的完成不能清除新写入者", async () => {
  const { root } = await fixture();
  const writeLeases = new Map<string, ExecutionScope>();
  const newer = createExecutionScope("Write");
  const plugin = await instance(root, { writeLeases, observeWrite: () => () => {
    for (const key of writeLeases.keys()) writeLeases.set(key, newer);
  } });
  expect((await plugin.run("Write")).isError).toBeFalsy();
  expect([...writeLeases.values()]).toEqual([newer]);
});

it("不同任务、路由和子调用单独刷新基准，不能冒用另一调用的新读取", async () => {
  const { root, folder } = await fixture();
  await fs.writeFile(path.join(folder, "item"), before);
  const plugin = await instance(root);
  await plugin.run("Read");
  await fs.writeFile(path.join(folder, "item"), other);
  for (const identity of [{ taskId: "task" }, { routeId: "route" }, { parentInvocationId: "child" }, { sessionId: "other" }]) {
    await plugin.run("Read", identity);
    expect((await plugin.run("Write")).content.startsWith(changed)).toBe(true);
  }
});

it.each(["Edit", "Write"])("%s 读取后删除、同名换件、审批后新建均拒绝沿用旧提案", async (name) => {
  const { root, folder } = await fixture();
  const file = path.join(folder, "item");
  const plugin = await instance(root);
  await fs.writeFile(file, before);
  await plugin.run("Read");
  await fs.rename(file, file + ".saved");
  expect((await plugin.run(name)).content.startsWith(changed)).toBe(true);
  await fs.writeFile(file, before);
  expect((await plugin.run(name)).content.startsWith(changed)).toBe(true);
  expect(await fs.readFile(file, "utf8")).toBe(before);
  const fresh = plugin.prepare(name, {}, "src/created");
  await fresh.permission();
  await fs.writeFile(path.join(folder, "created"), before);
  expect((await fresh.execute()).content.startsWith(changed)).toBe(true);
  expect(await fs.readFile(path.join(folder, "created"), "utf8")).toBe(before);
});

it.each(["Write", "Edit"])("%s 文件系统元数据无法区分时仍按读取的原始字节核对", async (name) => {
  const { folder, ctx } = await fixture();
  const file = path.join(folder, "item");
  await fs.writeFile(file, before);
  const registry = createReadFileRegistry();
  const read = ctx("Read");
  await createReadTool(registry).execute({ path: input.path, limit: 1 }, read);
  const key = readContextKey(read.scope);
  const physical = await fs.realpath(file);
  const previous = registry.lookup(physical, key)!;
  expect(previous.signature.digest).toBeTruthy();
  await fs.writeFile(file, other);
  // 模拟时间戳精度不足的卷：只有摘要保留读取时的值。
  registry.record(physical, readSignature(await fs.stat(file, { bigint: true }), previous.signature.digest), false, key);
  const write = name === "Edit" ? createEditTool(registry) : createWriteTool({}, registry);
  expect((await write.execute(input, ctx(name))).content.startsWith(changed)).toBe(true);
  expect(await fs.readFile(file, "utf8")).toBe(other);
});

it("重新读取确认缺失后可新建，同名文件抢先出现则不覆盖", async () => {
  const { root, folder } = await fixture();
  const file = path.join(folder, "item");
  const plugin = await instance(root);
  await expect(plugin.run("Read")).rejects.toMatchObject({ code: "ENOENT" });
  await fs.writeFile(file, other);
  expect((await plugin.run("Write")).content.startsWith(changed)).toBe(true);
  expect(await fs.readFile(file, "utf8")).toBe(other);
  await fs.unlink(file);
  await expect(plugin.run("Read")).rejects.toMatchObject({ code: "ENOENT" });
  expect((await plugin.run("Write")).isError).toBeFalsy();
  expect(await fs.readFile(file, "utf8")).toBe(input.content);
});

it.each([false, true])("批准新建后被抢占，必须先重读再允许覆盖（任务复核 %s）", async (recheck) => {
  const { root, folder } = await fixture();
  const file = path.join(folder, "item");
  const events: FileWriteActivity[] = [];
  const plugin = await instance(root, { writeActivity: (event) => events.push(event) });
  const operation = plugin.prepare("Write", { taskId: "a" });
  await operation.permission();
  await fs.writeFile(file, other);
  if (recheck) {
    const error: unknown = await Promise.resolve().then(operation.permission).catch((err) => err);
    expect(isWritePreventedError(error)).toBe(true);
    expect((error as Error).message.startsWith(changed)).toBe(true);
  } else {
    expect(await operation.execute()).toMatchObject({ isError: true, writePrevented: true, content: expect.stringContaining(changed) });
  }
  expect(events).toEqual([{ kind: "changed", scope: operation.scope, relative: input.path }]);
  const second = plugin.prepare("Write", { taskId: "a" });
  await second.permission();
  expect(await second.execute()).toMatchObject({ isError: true, writePrevented: true, content: expect.stringContaining(changed) });
  expect(await fs.readFile(file, "utf8")).toBe(other);
  await plugin.run("Read", { taskId: "a" });
  expect((await plugin.run("Write", { taskId: "a" })).isError).toBeFalsy();
  expect(await fs.readFile(file, "utf8")).toBe(input.content);
});

it("大小写指向同一文件时删除后无法通过换大小写绕过检查，独立目标可以分别写入", async () => {
  const { root, folder } = await fixture();
  const original = path.join(folder, "Item");
  const otherName = path.join(folder, "item");
  await fs.writeFile(original, before);
  const plugin = await instance(root);
  await plugin.run("Read", {}, "src/Item");
  if (await fs.stat(otherName).catch(() => undefined)) {
    await fs.unlink(original);
    const attempt = await plugin.run("Write");
    expect(attempt.content.startsWith(changed)).toBe(true);
    await expect(fs.stat(otherName)).rejects.toMatchObject({ code: "ENOENT" });
  } else {
    await fs.writeFile(otherName, other);
    expect((await plugin.run("Write")).isError).toBeFalsy();
    expect(await fs.readFile(original, "utf8")).toBe(before);
    expect(await fs.readFile(otherName, "utf8")).toBe(input.content);
  }
});

it("写入途中停止，直到句柄完成才释放原调用的占用", async () => {
  const { root, folder } = await fixture();
  await fs.writeFile(path.join(folder, "item"), before);
  const writeLeases = new Map<string, ExecutionScope>();
  const first = await instance(root, { writeLeases });
  const second = await instance(root, { writeLeases });
  const started = deferred(), release = deferred();
  const operation = first.prepare("Write");
  const original = fs.open;
  vi.spyOn(fs, "open").mockImplementationOnce(async (...args) => {
    const handle = await original(...args);
    const write = handle.writeFile.bind(handle);
    vi.spyOn(handle, "writeFile").mockImplementation(async (...params) => {
      started.resolve();
      await release.ready;
      return write(...params);
    });
    return handle;
  });
  const pending = operation.execute();
  await started.ready;
  operation.stop.abort();
  try {
    expect(writeLeases.size).toBe(1);
    expect((await second.run("Write")).content.startsWith(busy)).toBe(true);
  } finally { release.resolve(); }
  expect((await pending).isError).toBeFalsy();
  expect(writeLeases.size).toBe(0);
  expect(await fs.readFile(path.join(folder, "item"), "utf8")).toBe(input.content);
});

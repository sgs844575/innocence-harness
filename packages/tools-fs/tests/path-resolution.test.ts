import fs from "node:fs/promises";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { PermissionEngine, parseRuleSpec } from "@innocenceharness/harness-permissions";
import {
  createEditTool, createGlobTool, createGrepTool, createReadFileRegistry, createReadTool, createWriteTool,
} from "../src";
import { resolveWithin, workspaceScope } from "../src/paths";
import { setProcessRunnerForTests, type ProcessRunner } from "../src/search-engines";
import { fixture } from "./path-fixture";

it.each(["..local", "中文 目录/..config"])("双点开头的普通文件 %s 真实写入、读取和编辑一致", async (relative) => {
  const { root, ctx } = await fixture();
  const file = path.join(root, relative);
  const observer = vi.fn();
  const write = createWriteTool({ observeWrite: observer });
  const input = Object.freeze({ path: file, content: "\uFEFFalpha\r\nbeta\r\n" });
  const writeCtx = ctx("Write");
  const permission = write.permissionResource(input, writeCtx);
  expect(permission).toEqual({ action: "write", kind: "path", scope: relative });
  expect(write.permissionResource({ ...input }, writeCtx)).toEqual(permission);
  expect((await write.execute(input, writeCtx)).isError).toBeFalsy();
  expect(observer).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ target: file, scope: writeCtx.scope }));
  expect(input.path).toBe(file);
  const registry = createReadFileRegistry();
  const read = createReadTool(registry);
  const result = await read.execute({ path: relative, offset: 2, limit: 1 }, ctx("Read"));
  expect(result.content).toContain("2\tbeta");
  const edit = createEditTool(registry);
  const changed = await edit.execute({ path: relative, old_string: "beta", new_string: "gamma" }, ctx("Edit"));
  expect(changed.isError).toBeFalsy();
  expect(await fs.readFile(file, "utf8")).toBe("\uFEFFalpha\r\ngamma\r\n");
});

it.runIf(process.platform === "win32")("常规、短目录、扩展盘符和混合分隔形式共享同一资源和读取登记", async () => {
  const { root, ctx } = await fixture();
  const long = await fs.realpath(root);
  const extended = path.toNamespacedPath(long);
  const relative = "src/文 档.txt";
  const aliases = [root, long, extended, path.toNamespacedPath(root)];
  for (const spelling of aliases) {
    for (const other of aliases) {
      const input = path.join(other, relative);
      expect(resolveWithin(spelling, input)).toBe(path.join(spelling, relative));
      expect(workspaceScope(spelling, input)).toBe(relative);
    }
  }
  const observeWrite = vi.fn();
  const write = createWriteTool({ observeWrite });
  const rawPath = path.join(extended, relative);
  const args = { path: rawPath, content: "first\r\nsecond\r\n" };
  const writeCtx = ctx("Write");
  expect(write.permissionResource(args, writeCtx)).toMatchObject({ scope: relative });
  expect((await write.execute(args, writeCtx)).isError).toBeFalsy();
  expect(observeWrite).toHaveBeenCalledExactlyOnceWith({
    source: "write", target: path.join(root, relative), workspaceRoot: root, scope: writeCtx.scope, content: args.content,
  });
  expect(args.path).toBe(rawPath);
  const registry = createReadFileRegistry();
  const read = createReadTool(registry);
  const first = await read.execute({ path: long + "/src\\文 档.txt" }, ctx("Read"));
  expect(first.content).toContain("second");
  const second = await read.execute({ path: rawPath }, ctx("Read"));
  expect(second.content).toContain("重复读取注记");
  await fs.writeFile(path.join(root, relative), "external change\n", "utf8");
  const edit = createEditTool(registry, { observeWrite });
  const stale = await edit.execute({ path: rawPath, old_string: "second", new_string: "new" }, ctx("Edit"));
  expect(stale.content).toContain("上次读取之后");
  const editCtx = ctx("Edit", extended);
  const change = { path: path.join(root, relative), old_string: "external", new_string: "confirmed" };
  const withoutRead = await edit.execute(change, ctx("Edit", extended));
  expect(withoutRead.isError).toBe(true);
  expect(withoutRead.content).toContain("File changed. No changes written.");
  expect((await read.execute({ path: rawPath }, ctx("Read"))).content).toContain("external change");
  expect(edit.permissionResource(change, editCtx)).toMatchObject({ scope: relative });
  expect((await edit.execute(change, editCtx)).isError).toBeFalsy();
  expect(await fs.readFile(rawPath, "utf8")).toBe("confirmed change\n");
  expect(observeWrite).toHaveBeenCalledTimes(2);
});

it("规则对规范路径拒绝时不会发起审批或写入，也不改写原始参数", async () => {
  const { root, ctx } = await fixture();
  const observeWrite = vi.fn();
  const tool = createWriteTool({ observeWrite });
  const raw = path.toNamespacedPath(path.join(await fs.realpath(root), "src", "..denied"));
  const args = Object.freeze({ path: raw, content: "new" });
  const context = ctx(tool.name);
  const ask = vi.fn(async () => "allow" as const);
  const engine = new PermissionEngine({ mode: "ask", workspaceRoot: root, decider: { ask } });
  engine.addRules([parseRuleSpec("Write(src/..denied)", "deny")]);
  const resource = await tool.permissionResource(args, context);
  expect(resource.scope).toBe("src/..denied");
  const answer = await engine.resolve({ toolName: tool.name, args, resource }, tool);
  expect(answer.decision).toBe("deny");
  expect(ask).not.toHaveBeenCalled();
  expect(args.path).toBe(raw);
  await expect(fs.lstat(raw)).rejects.toMatchObject({ code: "ENOENT" });
  expect(observeWrite).not.toHaveBeenCalled();
});

it("读取时间保留文件系统已有的亚毫秒精度，大小不变时仍能发现变更", async () => {
  const { folder, ctx } = await fixture();
  const file = path.join(folder, "item");
  const read = createReadTool(createReadFileRegistry());
  await fs.writeFile(file, "first");
  await fs.utimes(file, 1700000000, 1700000000.00111);
  const first = await fs.stat(file);
  await read.execute({ path: file }, ctx("Read"));
  await fs.writeFile(file, "other");
  await fs.utimes(file, 1700000000, 1700000000.00185);
  const second = await fs.stat(file);
  const result = await read.execute({ path: file }, ctx("Read"));
  expect(result.content).toContain("other");
  if (first.mtimeMs !== second.mtimeMs) expect(result.content).toContain("文件变更注记");
});

it("写入、编辑声明与运行时一致拒绝显式空文本，仍允许空格、引号和换行", async () => {
  const { ctx } = await fixture();
  for (const tool of [createWriteTool(), createEditTool()]) {
    const fields = tool.parameters.properties as Record<string, { description: string; minLength: number }>;
    for (const key of (tool.name === "Edit" ? ["old_string", "new_string"] : ["content"])) {
      expect(fields[key]).toMatchObject({ type: "string", minLength: 1 });
      expect(fields[key].description).toMatch(/non-empty/i);
      const args = { path: "local", old_string: " ", new_string: "\n", content: " ' ", [key]: "" };
      await expect(tool.validateArgs!(args)).rejects.toThrow(key);
      await expect(tool.execute(args, ctx(tool.name))).rejects.toThrow(key);
      await expect(tool.validateArgs!({ ...args, [key]: " " })).resolves.toBeUndefined();
    }
  }
});

it.each(["Glob", "Grep"])("%s 使用已核实的相对子目录；越界在引擎启动之前拒绝", async (name) => {
  const { root, ctx, outside } = await fixture();
  const tool = name === "Glob" ? createGlobTool() : createGrepTool();
  const run = vi.fn<ProcessRunner>(async () => ({ exitCode: 0, stdout: "", stderr: "", incomplete: false }));
  setProcessRunnerForTests(run);
  const absolute = path.join(root, "src");
  const args = { path: absolute, pattern: "file" };
  const context = ctx(name);
  expect(tool.permissionResource(args, context)).toMatchObject({ scope: "src" });
  await tool.execute(args, context);
  expect(run.mock.calls.at(-1)?.[1].at(-1)).toBe("src");
  expect(args.path).toBe(absolute);
  run.mockClear();
  await expect(tool.execute({ ...args, path: outside }, ctx(name))).rejects.toThrow("越出工作区");
  expect(run).not.toHaveBeenCalled();
});

it.runIf(process.platform === "win32")("扩展路径尾分隔符仅接受已有目录，文件或缺失目标不放宽", async () => {
  const { root, folder, ctx } = await fixture();
  const dir = path.toNamespacedPath(folder);
  await fs.writeFile(path.join(dir, "foo"), "word");
  for (const sep of ["/", "\\"]) {
    const tool = createGrepTool({ searchEngine: "builtin" });
    const args = { path: dir + sep, pattern: "word" };
    const context = ctx(tool.name);
    const resource = await tool.permissionResource(args, context);
    expect(resource.scope).toBe("src");
    const engine = new PermissionEngine({ mode: "auto", workspaceRoot: root, decider: { ask: async () => "deny" } });
    expect((await engine.resolve({ toolName: tool.name, args, resource }, tool)).decision).toBe("allow");
    expect((await tool.execute(args, context)).content).toContain("src/foo:1: word");
    for (const name of ["foo", "missing"]) {
      expect(() => workspaceScope(root, path.join(dir, name) + sep)).toThrow("越出工作区");
    }
  }
});

it.each(["Read", "Glob", "Grep"])("%s 链接受实际目标拒绝约束，改指后重新授权", async name => {
  const { root, folder, ctx } = await fixture();
  const other = path.join(root, "other");
  await fs.mkdir(other);
  const link = path.join(root, "..alias");
  for (const dir of [other, folder]) await fs.writeFile(path.join(dir, "file"), "value");
  await fs.symlink(folder, link, "junction");
  const tool = name === "Read" ? createReadTool(createReadFileRegistry())
    : name === "Glob" ? createGlobTool() : createGrepTool();
  const suffix = name === "Read" ? "/file" : "";
  const args = { path: "..alias" + suffix, pattern: "value" };
  const check = async (engine: PermissionEngine) => engine.resolve({
    args, resource: await tool.permissionResource(args, ctx(name)), toolName: name,
  }, tool);
  const ask = vi.fn(async () => "allowSession" as const);
  const denied = new PermissionEngine({ mode: "auto", workspaceRoot: root, decider: { ask } });
  denied.addRules([parseRuleSpec(name + "(src" + suffix + ")", "deny")]);
  expect((await check(denied)).via).toBe("denyRule");
  const engine = new PermissionEngine({ mode: "ask", workspaceRoot: root, decider: { ask } });
  engine.addRules([parseRuleSpec(name + "(" + args.path + ")", "allow")]);
  expect((await check(engine)).via).toBe("ask");
  expect((await check(engine)).via).toBe("sessionGrant");
  await fs.unlink(link);
  await fs.symlink(other, link, "junction");
  expect((await check(engine)).via).toBe("ask");
  expect(ask).toHaveBeenCalledTimes(2);
});

it.runIf(process.platform === "win32")("实际磁盘文件相同时，路径大小写变化不丢已读记录", async () => {
  const { folder, ctx } = await fixture();
  await fs.writeFile(path.join(folder, "File"), "one");
  if (!await fs.stat(path.join(folder, "file")).catch(() => undefined)) return;
  const reader = createReadTool(createReadFileRegistry());
  await reader.execute({ path: "src/file" }, ctx("Read"));
  expect((await reader.execute({ path: "src/File" }, ctx("Read"))).content).toContain("重复读取注记");
});

it("公共边界解析禁止经双点开头的联接或硬链接处理归档输入和输出", async () => {
  const { root, outside } = await fixture();
  await fs.symlink(outside, path.join(root, "..draft"), "junction");
  await fs.writeFile(path.join(outside, "file"), "other");
  await fs.link(path.join(outside, "file"), path.join(root, "shared"));
  for (const input of ["..draft/file", "..draft/new/out", "shared"]) {
    expect(() => resolveWithin(root, input)).toThrow("越出工作区");
  }
});

it("工作区文件拒绝把字面反斜杠文件名误认成父级路径", async () => {
  const { root } = await fixture();
  expect(() => resolveWithin(root, "..\\draft/fake")).toThrow("越出工作区");
});

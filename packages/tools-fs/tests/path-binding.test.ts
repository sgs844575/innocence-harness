import fs from "node:fs/promises";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { createEditTool, createGlobTool, createReadFileRegistry, createReadTool, createWriteTool } from "../src";
import { setProcessRunnerForTests, type ProcessRunner } from "../src/search-engines";
import { fixture } from "./path-fixture";

const args = { path: "src/item", content: "new", old_string: "value", new_string: "new" };

it.each(["Write", "Edit"])("%s 审批后目标被同名替换，任务再次取资源也不能重新绑定", async (name) => {
  const { root, folder, ctx } = await fixture();
  const file = path.join(folder, "item");
  await fs.writeFile(file, "value");
  const tool = name === "Write" ? createWriteTool() : createEditTool();
  const context = ctx(name);
  expect(tool.permissionResource(args, context)).toMatchObject({ scope: args.path });
  await fs.rename(folder, path.join(root, "saved"));
  await fs.mkdir(folder);
  await fs.writeFile(file, "value");
  expect(() => tool.permissionResource({ ...args }, context)).toThrow(/changed|变化|变更/);
  const rejected = await tool.execute(args, { ...context, signal: new AbortController().signal });
  expect(rejected.isError).toBe(true);
  expect(await fs.readFile(file, "utf8")).toBe("value");
  expect(await fs.readFile(path.join(root, "saved", "item"), "utf8")).toBe("value");
  const next = ctx(name);
  await tool.permissionResource(args, next);
  expect((await tool.execute(args, next)).isError).toBeFalsy();
  expect(await fs.readFile(file, "utf8")).toBe("new");
});

it("整文件写入不能沿现有联接在外部创建任何父目录", async () => {
  const { root, outside, ctx } = await fixture();
  await fs.symlink(outside, path.join(root, "jump"), "junction");
  const tool = createWriteTool();
  const input = { path: "jump/nested/file", content: "unwanted" };
  const context = ctx("Write");
  expect(() => tool.permissionResource(input, context)).toThrow(/越出工作区|链接|link/i);
  expect((await tool.execute(input, ctx("Write"))).isError).toBe(true);
  expect(await fs.readdir(outside)).toEqual([]);
});

it.each(["Write", "Edit"])("%s 写入观察期间父目录被替换，保留外部和原文件，观察端收到一次失败", async (name) => {
  const { root, folder, outside, ctx } = await fixture();
  const other = path.join(outside, "item");
  await fs.writeFile(other, "value");
  await fs.writeFile(path.join(folder, "item"), "value");
  const finish = vi.fn();
  const observeWrite = vi.fn(async () => {
    await fs.rename(folder, path.join(root, "original"));
    await fs.symlink(outside, folder, "junction");
    return finish;
  });
  const tool = name === "Write" ? createWriteTool({ observeWrite }) : createEditTool(undefined, { observeWrite });
  const context = ctx(name);
  await tool.permissionResource(args, context);
  const outcome = await tool.execute(args, context);
  expect(outcome.isError).toBe(true);
  expect(finish).toHaveBeenCalledExactlyOnceWith(false);
  expect(observeWrite).toHaveBeenCalledOnce();
  expect(await fs.readFile(other, "utf8")).toBe("value");
  expect(await fs.readFile(path.join(root, "original", "item"), "utf8")).toBe("value");
});

it.each(["Write", "Edit"])("%s 拒绝现存多硬链接，不误写另一个路径", async (name) => {
  const { folder, outside, ctx } = await fixture();
  const other = path.join(outside, "item");
  await fs.writeFile(other, "value");
  await fs.link(other, path.join(folder, "item"));
  const tool = name === "Write" ? createWriteTool() : createEditTool();
  expect((await tool.execute(args, ctx(name))).isError).toBe(true);
  expect(await fs.readFile(other, "utf8")).toBe("value");
});

it.each(["Write", "Edit"])("%s 观察期间出现同名文件或内容变化，不能覆盖新版本", async (name) => {
  const { folder, ctx } = await fixture();
  const file = path.join(folder, "item");
  if (name === "Edit") await fs.writeFile(file, "value");
  const finish = vi.fn();
  const observeWrite = async () => {
    await fs.writeFile(file, "other version");
    return finish;
  };
  const tool = name === "Write" ? createWriteTool({ observeWrite }) : createEditTool(undefined, { observeWrite });
  expect((await tool.execute(args, ctx(name))).isError).toBe(true);
  expect(finish).toHaveBeenCalledExactlyOnceWith(false);
  expect(await fs.readFile(file, "utf8")).toBe("other version");
});

it("先前批准的别名不可切换到另一个根内读取目标，稳定的根内链接仍可读取", async () => {
  const { root, folder, ctx } = await fixture();
  const other = path.join(root, "second");
  const link = path.join(root, "alias");
  await fs.mkdir(other);
  await fs.writeFile(path.join(folder, "item"), "one");
  await fs.writeFile(path.join(other, "item"), "two");
  await fs.symlink(folder, link, "junction");
  const read = createReadTool(createReadFileRegistry());
  const input = { path: "alias/item" };
  const initial = ctx("Read");
  expect(read.permissionResource(input, initial)).toMatchObject({ scope: input.path });
  expect((await read.execute(input, initial)).content).toContain("one");
  const context = ctx("Read");
  await read.permissionResource(input, context);
  await fs.unlink(link);
  await fs.symlink(other, link, "junction");
  await expect(read.execute(input, context)).rejects.toThrow(/changed|变化|变更/);
});

it("读取打开前换成不同文件，不会消费未核实句柄中的内容", async () => {
  const { folder, ctx } = await fixture();
  const file = path.join(folder, "item");
  await fs.writeFile(file, "one");
  const read = createReadTool(createReadFileRegistry());
  const context = ctx("Read");
  await read.permissionResource(args, context);
  const open = fs.open;
  vi.spyOn(fs, "open").mockImplementationOnce(async (p, flags, mode) => {
    await fs.rename(file, file + "-old");
    await fs.writeFile(file, "private");
    return open(p, flags, mode);
  });
  await expect(read.execute(args, context)).rejects.toThrow(/changed|变化|变更/);
});

it("审批新建后出现同名文件，不能沿用新建许可覆盖它", async () => {
  const { folder, ctx } = await fixture();
  const tool = createWriteTool();
  const context = ctx("Write");
  await tool.permissionResource(args, context);
  const file = path.join(folder, "item");
  await fs.writeFile(file, "other");
  expect((await tool.execute(args, context)).isError).toBe(true);
  expect(await fs.readFile(file, "utf8")).toBe("other");
});

it.each(["Write", "Edit"])("%s 审批后原文件内容改变，不覆盖用户的新内容", async (name) => {
  const { folder, ctx } = await fixture();
  const file = path.join(folder, "item");
  await fs.writeFile(file, "value before");
  const tool = name === "Write" ? createWriteTool() : createEditTool();
  const context = ctx(name);
  await tool.permissionResource(args, context);
  await fs.writeFile(file, "value edited elsewhere");
  expect((await tool.execute(args, context)).isError).toBe(true);
  expect(await fs.readFile(file, "utf8")).toBe("value edited elsewhere");
});

it("父目录创建中途变为联接，不继续创建更深一层", async () => {
  const { root, outside, ctx } = await fixture();
  const mkdir = fs.mkdir;
  vi.spyOn(fs, "mkdir").mockImplementationOnce(async (target) => {
    await mkdir(target);
    await fs.rename(target, path.join(root, "saved"));
    await fs.symlink(outside, target, "junction");
    return undefined;
  });
  const outcome = await createWriteTool().execute({ path: "first/nested/new", content: "no" }, ctx("Write"));
  expect(outcome.isError).toBe(true);
  expect(await fs.readdir(outside)).toEqual([]);
});

it("保持既有工作区上层的稳定别名，但实际根改变后不能沿用旧许可", async () => {
  const { root, outside, folder, ctx } = await fixture();
  const child = path.join(outside, "child");
  const other = path.join(folder, "child");
  await fs.mkdir(child);
  await fs.mkdir(other);
  const alias = path.join(root, "alias");
  await fs.symlink(outside, alias, "junction");
  const tool = createWriteTool();
  const first = ctx("Write", path.join(alias, "child"));
  const initial = { path: "item", content: "allowed" };
  await tool.permissionResource(initial, first);
  expect((await tool.execute(initial, first)).isError).toBeFalsy();
  expect(await fs.readFile(path.join(child, "item"), "utf8")).toBe("allowed");
  const later = ctx("Write", path.join(alias, "child"));
  const input = { path: "other", content: "blocked" };
  await tool.permissionResource(input, later);
  await fs.unlink(alias);
  await fs.symlink(folder, alias, "junction");
  expect((await tool.execute(input, later)).isError).toBe(true);
  expect(await fs.readdir(other)).toEqual([]);
});

it("写入打开阶段目标被替换，不能清空新对象", async () => {
  const { folder, ctx } = await fixture();
  const file = path.join(folder, "item");
  await fs.writeFile(file, "value");
  const open = fs.open;
  vi.spyOn(fs, "open").mockImplementationOnce(async (target, flags, mode) => {
    await fs.rename(file, file + "-old");
    await fs.writeFile(file, "preserve");
    return open(target, flags, mode);
  });
  const result = await createWriteTool().execute(args, ctx("Write"));
  expect(result.isError).toBe(true);
  expect(await fs.readFile(file, "utf8")).toBe("preserve");
  expect(await fs.readFile(file + "-old", "utf8")).toBe("value");
});

it("观察端中止后不启动写入，旧目标保持，回调失败仅一次", async () => {
  const { folder, ctx } = await fixture();
  const stop = new AbortController();
  const finish = vi.fn();
  const tool = createWriteTool({ observeWrite: () => { stop.abort(); return finish; } });
  await expect(tool.execute(args, { ...ctx("Write"), signal: stop.signal })).rejects.toMatchObject({ name: "AbortError" });
  expect(finish).toHaveBeenCalledExactlyOnceWith(false);
  expect(await fs.readdir(folder)).toEqual([]);
});

it("显式只读文件拒绝写入，不通过其他文件或替代路径重试", async () => {
  const { folder, ctx } = await fixture();
  const file = path.join(folder, "item");
  await fs.writeFile(file, "value");
  await fs.chmod(file, 0o444);
  try {
    const result = await createWriteTool().execute(args, ctx("Write"));
    expect(result.isError).toBe(true);
    expect(result.content).toMatch(/EACCES|EPERM|read-only|只读/);
    expect(await fs.readFile(file, "utf8")).toBe("value");
    expect(await fs.readdir(folder)).toEqual(["item"]);
  } finally {
    await fs.chmod(file, 0o644);
  }
});

it("搜索能力探测期间基准被联接替换，外部引擎与回退都不得搜索", async () => {
  const { root, outside, folder, ctx } = await fixture();
  const runner = vi.fn<ProcessRunner>(async () => {
    await fs.rename(folder, path.join(root, "saved"));
    await fs.symlink(outside, folder, "junction");
    return { exitCode: 0, stdout: "", stderr: "", incomplete: false };
  });
  setProcessRunnerForTests(runner);
  const search = createGlobTool();
  const input = { pattern: "*", path: "src" };
  const context = ctx("Glob");
  await search.permissionResource(input, context);
  await expect(search.execute(input, context)).rejects.toThrow(/越出工作区|changed|变化|变更/);
  expect(runner).toHaveBeenCalledOnce();
});

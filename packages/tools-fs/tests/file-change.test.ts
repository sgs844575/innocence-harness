import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Context } from "@innocenceharness/kernel";
import { createExecutionScope, ToolsPlugin, type ToolContext } from "@innocenceharness/harness-tools";
import createFsPlugin, {
  createEditTool, createWriteTool, editTool, FsPlugin, isFileChangeTool, planFileChange, writeTool,
} from "../src";

const target = "src/example.txt";
const args = (old_string: string, new_string: string, replace_all?: boolean) => ({
  path: target, old_string, new_string, ...(replace_all !== undefined && { replace_all }),
});
const bytes = (text: string) => new TextEncoder().encode(text);

describe("文件改动预演与真实内置工具", () => {
  let root: string;
  let kernel: Context;
  const context = (name: string): ToolContext => ({
    workspaceRoot: root, signal: new AbortController().signal, log() {}, scope: createExecutionScope(name),
  });
  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), "file-plan-"));
    await fs.mkdir(path.join(root, "src"));
    kernel = new Context();
    await kernel.plugin(ToolsPlugin);
    await kernel.plugin(createFsPlugin({ searchEngine: "builtin", allowFileChangeRecovery: true }));
  });
  afterEach(async () => {
    await kernel.fiber.dispose();
    await fs.rm(root, { recursive: true, force: true });
  });

  it("只认本模块工厂实际注册的对应实例，不能复用同名、自建、克隆或已卸载对象", async () => {
    const other = new Context();
    await other.plugin(ToolsPlugin);
    await other.plugin(createFsPlugin({ allowFileChangeRecovery: true }));
    try {
      for (const name of ["Edit", "Write"] as const) {
        const tool = kernel.tools.get(name)!;
        expect(isFileChangeTool(name, tool)).toBe(true);
        expect(isFileChangeTool(name, other.tools.get(name))).toBe(true);
        expect(isFileChangeTool(name, kernel.tools.get(name === "Edit" ? "Write" : "Edit"))).toBe(false);
        for (const fake of [
          null, {}, undefined, { name }, { ...tool }, Object.create(tool), new Proxy(tool, {}),
          createEditTool(), createWriteTool(), editTool, writeTool,
        ]) expect(isFileChangeTool(name, fake)).toBe(false);
        expect(Reflect.set(tool, "execute", async () => ({ content: "different" }))).toBe(false);
      }
      const retired = other.tools.get("Edit");
      await other.fiber.dispose();
      expect(isFileChangeTool("Edit", retired)).toBe(false);
      expect(isFileChangeTool("Edit", kernel.tools.get("Edit"))).toBe(true);
    } finally {
      await other.fiber.dispose();
    }
  });

  it("未确认本次装配写入约束时，工具仍可使用但不能签发恢复证明", async () => {
    const restricted = new Context();
    try {
      await restricted.plugin(ToolsPlugin);
      await restricted.plugin(FsPlugin);
      for (const name of ["Write", "Edit"] as const) {
        const tool = restricted.tools.get(name);
        expect(tool).toBeDefined();
        expect(isFileChangeTool(name, tool)).toBe(false);
      }
    } finally {
      await restricted.fiber.dispose();
    }
  });

  it.each([
    ["带字节序标记的混合行尾", "\uFEFF首\r\n乙\r\n丙\n", args("乙\n", "新\n行\n"), "\uFEFF首\r\n新\r\n行\r\n丙\r\n"],
    ["前后空行", "\n\na\n\n", args("a", "\nb\n"), "\n\n\nb\n\n\n"],
    ["字面替换", "old\n", args("old", "$&$$$1"), "$&$$$1\n"],
    ["全部替换", "x\r\nx\r\n", args("x\n", "y\n", true), "y\r\ny\r\n"],
    ["双引号", "说“甲”", args('说"甲"', '答 "乙"'), "答 “乙”"],
    ["单引号", "‘甲’", args("'甲'", "'乙'"), "‘乙’"],
    ["行号前缀", "first\nsecond\n", args("1: first\n2\tsecond", "done"), "done\n"],
    ["字面转义", "a\tb\nc", args("a\\tb\\nc", "z\\nq"), "z\nq"],
    ["字符转义", "汉字", args("\\u6c49", "文"), "文字"],
    ["缩进", "head\n    a\n    b\ntail", args("a\n  b", "    x", false), "head\n    x\ntail"],
    ["区块锚点", "one\nabcdefghij\nend\n", args("one\nabcdeXghij\nend", "done"), "done\n"],
  ] as const)("Edit %s 与工具产出的实际字节一致", async (_case, original, input, expected) => {
    const file = path.join(root, target);
    await fs.writeFile(file, original, "utf8");
    const preview = planFileChange("Edit", Object.freeze(input), bytes(original));
    expect(preview).toEqual(bytes(expected));
    const tool = kernel.tools.get("Edit")!;
    await tool.validateArgs?.(input);
    const result = await tool.execute(input, context("Edit"));
    expect(result.isError).toBeFalsy();
    expect(Uint8Array.from(await fs.readFile(file))).toEqual(preview);
  });

  it.each([null, "", "旧内容", "old\r\n"] as const)("Write 覆盖或新建 %s 原样保留换行与内容", async (original) => {
    const input = { path: target, content: "\uFEFF新内容 🌱\r\n\n" };
    const file = path.join(root, target);
    if (original !== null) await fs.writeFile(file, original, "utf8");
    const preview = planFileChange("Write", input, original === null ? null : bytes(original));
    expect(preview).toEqual(bytes(input.content));
    const result = await kernel.tools.get("Write")!.execute(input, context("Write"));
    expect(result.isError).toBeFalsy();
    expect(Uint8Array.from(await fs.readFile(file))).toEqual(preview);
  });

  it.each([
    ["Edit", args("", "ok")], ["Edit", args("old", "")], ["Write", { path: target, content: "" }],
  ] as const)("显式空字符串按现有 %s 入参约束拒绝", async (name, input) => {
    expect(planFileChange(name, input, bytes("old"))).toBeNull();
    const tool = kernel.tools.get(name)!;
    await expect(tool.validateArgs!(input)).rejects.toThrow();
    await expect(tool.execute(input, context(name))).rejects.toThrow();
  });

  it.each([
    ["abc", args("xyz", "x")],
    ["repeat\nrepeat\n", args("repeat", "x")],
    ['“a”\n"a”', args('"a"', "x")],
    ["  a\n   a\n", args("  a  ", "x")],
    ["   a\n  b\n", args("a\n b", "x", true)],
  ] as const)("未找到、非唯一或宽匹配被禁止时拒绝 %s", async (original, input) => {
    await fs.writeFile(path.join(root, target), original, "utf8");
    expect(planFileChange("Edit", input, bytes(original))).toBeNull();
    const result = await kernel.tools.get("Edit")!.execute(input, context("Edit"));
    expect(result.isError).toBe(true);
    expect(result.content).toContain("Read");
    expect(await fs.readFile(path.join(root, target), "utf8")).toBe(original);
  });
});

describe("同步预演的输入边界", () => {
  it("不读写、不调用参数访问器，对外返回独立字节数组", () => {
    const read = vi.spyOn(fs, "readFile");
    const write = vi.spyOn(fs, "writeFile");
    const mkdir = vi.spyOn(fs, "mkdir");
    try {
      const before = bytes("old");
      const input = Object.freeze(args("old", "new"));
      const first = planFileChange("Edit", input, before);
      expect(first).toBeInstanceOf(Uint8Array);
      first![0] = 0;
      expect(planFileChange("Edit", input, before)).toEqual(bytes("new"));
      expect(before).toEqual(bytes("old"));
      expect(planFileChange("Write", { path: target, content: "new" }, null)).toEqual(bytes("new"));
      const access = vi.fn(() => "new");
      const unsafe = Object.defineProperty({ path: target }, "content", { get: access, enumerable: true });
      expect(planFileChange("Write", unsafe, null)).toBeNull();
      expect(access).not.toHaveBeenCalled();
      expect(read).not.toHaveBeenCalled();
      expect(write).not.toHaveBeenCalled();
      expect(mkdir).not.toHaveBeenCalled();
    } finally {
      read.mockRestore();
      write.mockRestore();
      mkdir.mockRestore();
    }
  });

  it("严格限制工具名称、字段、可选参数和原件", () => {
    const edit = args("old", "new");
    for (const input of [
      { ...edit, file_path: "other" }, { ...edit, replace_all: 1 }, { ...edit, replace_all: "true" },
      { ...edit, replace_all: undefined }, { ...edit, old_string: 42 }, { ...edit, new_string: null },
      { ...edit, extra: true }, { ...edit, [Symbol()]: "other" }, Object.create(edit), null,
    ]) expect(planFileChange("Edit", input, bytes("old"))).toBeNull();
    expect(planFileChange("Edit", edit, null)).toBeNull();
    expect(planFileChange("Edit", args("old", "old"), bytes("old"))).toBeNull();
    expect(planFileChange("Write", { path: target, content: "old" }, bytes("old"))).toBeNull();
    expect(planFileChange("Write", { ...edit, content: "write" }, null)).toBeNull();
    expect(planFileChange("Read" as never, { path: target, content: "write" }, null)).toBeNull();
    expect(planFileChange("Write", { path: target, content: "write" }, {} as never)).toBeNull();
  });

  it("宽容匹配只有空片段时不插入新内容，最坏比较量过大的区块拒绝预演", () => {
    expect(planFileChange("Edit", args(" ", "insert"), bytes("tail\n"))).toBeNull();
    const line = "x".repeat(4000);
    const original = "first\n" + line + "\nlast";
    const drift = "first\n" + line + "y\nlast";
    expect(planFileChange("Edit", args(drift, "small"), bytes(original))).toBeNull();
    expect(planFileChange("Edit", args(original, "small"), bytes(original))).toEqual(bytes("small"));
  });

  it("保留可由主机比对的绝对路径和反斜杠，拒绝控制字符、越级路径与设备片段", () => {
    for (const path of [target, "./src/a", "src\\a", "D:\\work\\file", "/workspace/file"]) {
      expect(planFileChange("Write", { path, content: "body" }, null)).toEqual(bytes("body"));
    }
    for (const path of [
      "", " ", ".", "..", "a/../b", "a\\..\\b", "a/.. /b", "a\0b", "a\nb", "a\tb", "name:other",
      "C:relative", "x/", "\\\\.\\pipe\\file", "dir/CON.txt", "NUL", "COM1",
    ]) expect(planFileChange("Write", { path, content: "body" }, null)).toBeNull();
  });

  it("拒绝无法完整显示的原件或替换，包括非法编码、控制字节和孤立代理项", () => {
    for (const original of [bytes("a\0b"), bytes("a\u0085b"), new Uint8Array([0xc0, 0xaf])]) {
      expect(planFileChange("Edit", args("a", "b"), original)).toBeNull();
      expect(planFileChange("Write", { path: target, content: "new" }, original)).toBeNull();
    }
    for (const text of ["a\0b", "a\u001bb", "a\u007fb", "\ud800", "\udc00"]) {
      expect(planFileChange("Write", { path: target, content: text }, null)).toBeNull();
      expect(planFileChange("Edit", args("a", text), bytes("a"))).toBeNull();
    }
  });

  it("按前后合计字节限制预演，大量重复替换须在产生超大结果前停止", () => {
    const size = 256 * 1024;
    const full = "文".repeat((size - 1) / 3);
    expect(planFileChange("Write", { path: target, content: full }, bytes("a"))?.length).toBe(size - 1);
    expect(planFileChange("Write", { path: target, content: full }, bytes("ab"))).toBeNull();
    expect(planFileChange("Edit", args("a", "文".repeat(200), true), bytes("a".repeat(10_000)))).toBeNull();
    expect(planFileChange("Edit", args("old", "x"), bytes("old" + "a".repeat(size)))).toBeNull();
  });
});

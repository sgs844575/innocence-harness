
import fs from "node:fs/promises";
import io from "node:fs";
import { execFileSync } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { commandWorkingDirectory, parseRuleSpec, PermissionEngine, resolveWorkspaceTarget } from "../src";
import { normalizeRulePaths } from "../src/path-normalize";

async function fixture(run: (root: string, short: string) => Promise<void>) {
  const short = await fs.mkdtemp(path.join(os.tmpdir(), "workspace-path-"));
  try { await run(await fs.realpath(short), short); }
  finally { await fs.rm(short, { recursive: true, force: true, maxRetries: 3 }); }
}

it("完整上级路径段才越界，允许普通点号文件名和多级待创建路径", () => fixture(async root => {
  expect(resolveWorkspaceTarget(root, ".")).toEqual({ absolute: root, relative: "." });
  for (const name of ["..draft", "aux notes.txt", "com1 example/child", "中文 (草稿)/src/test.ts", "data/a'b.md", "test/..ok/doc"]) {
    const input = path.join(root, name);
    expect(resolveWorkspaceTarget(root, input)).toEqual({ absolute: input, relative: name });
    expect(resolveWorkspaceTarget(root, name)).toEqual({ absolute: input, relative: name });
  }
  expect(resolveWorkspaceTarget(root, "src/../doc/a")).toEqual({ absolute: path.join(root, "doc/a"), relative: "doc/a" });
  for (const item of ["..", "../sibling", root + "Other", "test\0file"])
    expect(resolveWorkspaceTarget(root, item)).toBeUndefined();
  expect(commandWorkingDirectory(root)).toBe(root);
}));

describe.runIf(process.platform === "win32")("本地盘符与目录名", () => {
  it("同一工作区四种根与四种目标交叉比较，创建前即可按文件授权、按原件留档", () => fixture(async (root, short) => {
    const roots = new Set([root, short, path.toNamespacedPath(root), path.toNamespacedPath(short)]);
    for (const owner of roots) for (const alias of roots) {
      const target = path.join(alias, "Docs", "未创建", "a.md");
      const request = { toolName: "Write", args: { path: target, content: "fixture" } };
      const expected = "Docs/未创建/a.md";
      expect(resolveWorkspaceTarget(owner, target)).toEqual({ relative: expected, absolute: path.join(owner, expected) });
      expect(normalizeRulePaths(request, owner).args.path).toBe(expected);
      const engine = new PermissionEngine({ workspaceRoot: owner, mode: "auto", decider: { ask: async () => "allow" } });
      engine.addRules([{ name: "file", match: ({ args }) => args.path === expected ? "deny" : "skip" }]);
      const result = await engine.resolve({
        ...request, resource: { action: "write", kind: "path", scope: expected },
      }, { readOnly: false, sideEffect: "paths" });
      expect(result).toMatchObject({ decision: "deny", via: "denyRule" });
      expect(request.args.path).toBe(target);
    }
    for (const ordinary of [root, short]) {
      expect(commandWorkingDirectory(path.toNamespacedPath(ordinary))).toBe(ordinary);
      expect(commandWorkingDirectory(ordinary)).toBe(ordinary);
    }
  }));

  it("扩展根目录的分隔符写法不能改变项目文件拒绝规则", () => fixture(async root => {
    const target = path.join(root, "draft.md");
    const extended = path.toNamespacedPath(root);
    for (const prefix of ["//", "\\/", "/\\"]) {
      const workspaceRoot = prefix + extended.slice(2).replaceAll("\\", "/");
      const resource = resolveWorkspaceTarget(workspaceRoot, target);
      expect(resource?.relative).toBe("draft.md");
      const engine = new PermissionEngine({ workspaceRoot, mode: "auto", decider: { ask: async () => "allow" } });
      engine.addRules([parseRuleSpec("Read(draft.md)", "deny")]);
      const result = await engine.resolve({
        toolName: "Read", args: { path: target }, resource: { kind: "path", action: "read", scope: "draft.md" },
      }, { readOnly: true, sideEffect: "none" });
      expect(result).toMatchObject({ decision: "deny", via: "denyRule" });
    }
  }));

  it("不接受设备路径、歧义名称、目录联接或仅名称相似的别名", () => fixture(async root => {
    const base = path.join(root, "project");
    await fs.mkdir(base);
    const alias = path.join(root, "OTHER~1");
    const junction = path.join(root, "PROJEC~1");
    await fs.mkdir(alias);
    await fs.symlink(base, junction, "junction");
    for (const dir of [alias, junction, base + "-other"]) {
      expect(resolveWorkspaceTarget(base, path.join(dir, "a.txt"))).toBeUndefined();
      expect(resolveWorkspaceTarget(dir, path.join(base, "a.txt"))).toBeUndefined();
    }
    const prefix = path.toNamespacedPath(base);
    for (const input of ["\\\\.\\C:\\work", "\\\\?\\GLOBALROOT\\x", prefix + "\\a.\\b",
      prefix + "\\..\\b", prefix + "\\x:alternate", prefix + "\\x ", prefix + "\\con.txt", "D:example"])
      expect(resolveWorkspaceTarget(base, input)).toBeUndefined();
    for (const dir of [prefix + "\\missing", "\\\\.\\C:\\folder", prefix + "."])
      expect(commandWorkingDirectory(dir)).toBe(dir);
  }));
});


it.runIf(process.platform === "win32")("同一文件的旧短名拒绝和规范长名拒绝都优先于允许，短名不能额外放行", () => fixture(async root => {
  const directory = "DirectoryForAliases";
  await fs.mkdir(path.join(root, directory));
  const short = execFileSync(process.env.ComSpec ?? "cmd.exe", ["/d", "/s", "/c", "for %D in (DirectoryForAliases) do @echo %~snxD"],
    { encoding: "utf8", cwd: root, windowsHide: true }).trim();
  if (!short.includes("~")) return; // 卷上未开启短文件名
  const alias = short + "/article.md";
  const long = directory + "/article.md";
  const engine = new PermissionEngine({ mode: "ask", workspaceRoot: root, decider: { ask: async () => "deny" } });
  const resolve = (file: string) => engine.resolve({
    toolName: "Read", resource: { action: "read", kind: "path", scope: long }, args: { path: file },
  }, { readOnly: true, sideEffect: "none" });
  engine.addRules([parseRuleSpec("Read(" + alias + ")", "allow")]);
  expect((await resolve(alias)).via).toBe("ask");
  engine.addRules([parseRuleSpec("Read(" + alias + ")", "deny"), parseRuleSpec("Read(**)", "allow")]);
  for (const value of [alias, path.join(root, alias), path.toNamespacedPath(path.join(root, alias))])
    expect((await resolve(value)).via).toBe("denyRule");
  const canonical = new PermissionEngine({ mode: "auto", workspaceRoot: root, decider: { ask: async () => "allow" } });
  canonical.addRules([parseRuleSpec("Read(" + long + ")", "deny")]);
  await expect(canonical.resolve({
    toolName: "Read", resource: { action: "read", kind: "path", scope: long }, args: { path: alias },
  }, { readOnly: true, sideEffect: "none" })).resolves.toMatchObject({ via: "denyRule" });
}));

it.runIf(process.platform === "win32")("审批阶段若无法重验路径，不以外部绝对路径绕开原文件拒绝", () => fixture(async root => {
  const engine = new PermissionEngine({ workspaceRoot: root, mode: "auto", decider: { ask: async () => "allow" } });
  const target = path.toNamespacedPath(path.join(root, "hold.txt"));
  const normalized = resolveWorkspaceTarget(root, target)!;
  engine.addRules([parseRuleSpec("Read(hold.txt)", "deny")]);
  const stub = vi.spyOn(io, "lstatSync").mockImplementationOnce(() => { throw Object.assign(new Error(), { code: "EBUSY" }); });
  try {
    const result = await engine.resolve({
      toolName: "Read", resource: { action: "read", kind: "path", scope: normalized.relative }, args: { path: target },
    }, { readOnly: true, sideEffect: "none" });
    expect(result.decision).toBe("deny");
  } finally { stub.mockRestore(); }
  expect(resolveWorkspaceTarget(root, target)).toEqual(normalized);
  for (const cwd of [path.toNamespacedPath(root).replaceAll("\\", "/"), path.toNamespacedPath(root) + "\\"]) {
    expect(commandWorkingDirectory(cwd)).toBe(root);
    expect(resolveWorkspaceTarget(cwd, "test.txt")?.relative).toBe("test.txt");
  }
}));

import { execFile, execFileSync, type ExecFileOptions } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { workspaceGitCommit, workspaceGitStageAll, workspaceGitSummary } from "./workspaceCommit";

const base = realpathSync(tmpdir());
const fixtures: string[] = [];
const prefix = "packages/[a] 目录/";

afterEach(() => {
  for (const root of fixtures.splice(0)) {
    if (path.dirname(realpathSync(root)) !== base || !path.basename(root).startsWith("ih-commit-test-")) {
      throw new Error("unexpected fixture path");
    }
    rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  }
});

function fixture(empty = false) {
  const root = mkdtempSync(path.join(base, "ih-commit-test-"));
  fixtures.push(root);
  const sub = path.join(root, prefix);
  const git = (...args: string[]) => execFileSync("git", ["-C", root, ...args], {
    stdio: "pipe", windowsHide: true, encoding: "utf8",
  });
  const write = (name: string, value: string) => {
    const file = path.join(root, name);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, value, "utf8");
  };
  git("init", "-q", "-b", "main");
  git("config", "user.name", "test");
  git("config", "user.email", "test@example.invalid");
  git("config", "core.autocrlf", "false");
  git("config", "core.quotepath", "false");
  git("config", "commit.gpgSign", "false");
  git("config", "core.hooksPath", path.join(root, ".git", "disabled-hooks"));
  if (!empty) {
    write(prefix + "change.ts", "original");
    write(prefix + "gone.ts", "deleted");
    write("outside.ts", "original");
    write("packages/remove.ts", "outside");
    git("add", "-A");
    git("commit", "-qm", "init");
  }
  write(prefix + "change.ts", "staged");
  write("outside.ts", "outside staged");
  write("packages/new.ts", "outside new");
  if (!empty) {
    rmSync(path.join(sub, "gone.ts"));
    rmSync(path.join(root, "packages/remove.ts"));
  }
  git("add", "-A");
  write("outside.ts", "outside unstaged");
  write(prefix + "change.ts", "unstaged");
  write(prefix + "nested/new.ts", "new");
  write(prefix + "nested/second.ts", "second");
  write("packages/other.ts", "outside untracked");
  const index = () => readFileSync(path.join(root, ".git/index"));
  const outside = () => git("diff", "--cached", "--no-renames", "--", "outside.ts", "packages/remove.ts", "packages/new.ts");
  return { root, sub, git, index, outside };
}

function hook(root: string, name: string, body: string) {
  const hooks = path.join(root, ".git", "disabled-hooks");
  mkdirSync(hooks, { recursive: true });
  writeFileSync(path.join(hooks, name), `#!/bin/sh\n${body}\n`, { mode: 0o755, encoding: "utf8" });
}

// 在同一个真实仓库中模拟只识别钩子目录的旧版命令行。
const runGit = promisify(execFile);
const legacyExec = (async (file: string, args: string[], options: ExecFileOptions) => {
  if (args.includes("hook") && args.includes("list")) throw Object.assign(new Error("unsupported"), { code: 129 });
  return runGit(file, args, options);
}) as never;

// 每例在独立仓库内执行多次子进程和真实钩子，避免全仓并发时提前清理仍在使用的夹具。
describe("子目录提交范围", { timeout: 30_000 }, () => {
  it("明确禁用事务钩子时拒绝继续，不绕过用户设置", async () => {
    const { sub, git } = fixture();
    const head = git("rev-parse", "HEAD");
    const exec = async (file: string, args: string[], options: ExecFileOptions) => {
      if (args.includes("hook") && args.includes("list")) return { stdout: "event-disabled\tguard\0", stderr: "" };
      return runGit(file, args, options);
    };
    expect(await workspaceGitCommit(sub, "disabled", false, { exec: exec as never })).toEqual({
      ok: false, scopeError: "scope-unavailable",
    });
    expect(git("rev-parse", "HEAD")).toBe(head);
  });

  it.each(["sub", "root"])("生成说明期间有人在 %s 新增暂存，保留对方的暂存并拒绝提交", async (where) => {
    const { root, sub, git } = fixture();
    const head = git("rev-parse", "HEAD");
    const result = await workspaceGitCommit(where === "root" ? root : sub, "", false, {
      generate: async () => {
        git("add", "--", ":(literal)" + prefix + "nested/new.ts");
        return "generated";
      },
    });
    expect(result).toEqual({ ok: false, scopeError: "scope-changed" });
    expect(git("rev-parse", "HEAD")).toBe(head);
    expect(git("show", ":" + prefix + "nested/new.ts")).toBe("new");
  });

  it.each([
    ["pre-commit", false], ["pre-commit", true], ["prepare-commit-msg", false], ["commit-msg", false],
  ] as const)("阻止 %s 钩子扩大提交范围，包含未暂存 %s", async (name, all) => {
    const { root, sub, git, outside, index } = fixture();
    const siblings = outside();
    const before = index();
    const head = git("rev-parse", "HEAD");
    hook(root, name, "echo ran > .git/hook-ran\ngit add -A -- .");
    const result = await workspaceGitCommit(sub, "scoped", all);
    expect(readFileSync(path.join(root, ".git/hook-ran"), "utf8").trim()).toBe("ran");
    expect(result).toEqual({ ok: false, scopeError: "scope-changed" });
    expect(git("rev-parse", "HEAD")).toBe(head);
    expect(outside()).toBe(siblings);
    if (!all) expect(index()).toEqual(before);
    expect(readFileSync(path.join(sub, "change.ts"), "utf8")).toBe("unstaged");
  });

  it.each([false, true])("保留原有钩子和事务输入，不修改仓库钩子目录设置，兼容模式 %s", async (legacy) => {
    const { root, sub, git } = fixture();
    const original = git("config", "core.hooksPath");
    hook(root, "pre-commit", "echo pre >> .git/hook-log");
    hook(root, "post-index-change", "echo index >> .git/hook-log");
    hook(root, "prepare-commit-msg", "echo prepare >> .git/hook-log");
    hook(root, "commit-msg", "echo message >> .git/hook-log");
    hook(root, "reference-transaction", "echo $1 >> .git/hook-log\ncat >> .git/hook-log");
    hook(root, "post-commit", "echo post >> .git/hook-log");
    expect(await workspaceGitCommit(sub, "checked", false, legacy ? { exec: legacyExec } : {})).toMatchObject({ ok: true });
    const log = readFileSync(path.join(root, ".git/hook-log"), "utf8").split(/\r?\n/);
    expect(log).toEqual(expect.arrayContaining(["index", "pre", "prepare", "message", "prepared", "committed", "post"]));
    expect(log.filter((line) => line === "pre")).toHaveLength(1);
    expect(log).toContain(git("rev-parse", "HEAD~1").trim() + " " + git("rev-parse", "HEAD").trim() + " refs/heads/main");
    expect(git("config", "core.hooksPath")).toBe(original);
  });

  it("兼容模式也拒绝钩子追加目录外文件", async () => {
    const { root, sub, git, index } = fixture();
    const before = index();
    const head = git("rev-parse", "HEAD");
    hook(root, "pre-commit", "git add -A -- .");
    expect(await workspaceGitCommit(sub, "guarded", false, { exec: legacyExec })).toEqual({
      ok: false, scopeError: "scope-changed",
    });
    expect(git("rev-parse", "HEAD")).toBe(head);
    expect(index()).toEqual(before);
  });

  it("生成摘要和全部暂存都限定在本目录，完整列出嵌套文件", async () => {
    const { sub, git, index, outside } = fixture();
    const before = index();
    const summary = await workspaceGitSummary(sub);
    expect(summary).toContain("nested/new.ts");
    expect(summary).toContain("nested/second.ts");
    expect(summary).toContain("gone.ts");
    expect(summary).not.toMatch(/outside\.ts|remove\.ts|other\.ts/);
    expect(index()).toEqual(before);
    const staged = outside();
    expect(await workspaceGitStageAll(sub)).toEqual({ ok: true });
    expect(outside()).toBe(staged);
    expect(git("show", ":" + prefix + "change.ts")).toBe("unstaged");
    expect(git("show", ":" + prefix + "nested/new.ts")).toBe("new");
    expect(git("ls-files", "--", "packages/other.ts")).toBe("");
  });

  it.each([false, true])("仅提交本目录已暂存内容，保留后续手改和目录外暂存，空仓 %s", async (empty) => {
    const { sub, git, outside, index } = fixture(empty);
    const before = index();
    const siblings = outside();
    let received = "";
    const result = await workspaceGitCommit(sub, "", false, {
      generate: async (summary) => { received = summary; return "selected changes"; },
    });
    expect(result).toMatchObject({ ok: true });
    expect(received).toContain("change.ts");
    expect(received).not.toMatch(/outside\.ts|other\.ts|nested|remove\.ts/);
    expect(index()).toEqual(before);
    expect(outside()).toBe(siblings);
    expect(git("show", "HEAD:" + prefix + "change.ts")).toBe("staged");
    expect(readFileSync(path.join(sub, "change.ts"), "utf8")).toBe("unstaged");
    expect(git("ls-tree", "-r", "--name-only", "HEAD")).not.toMatch(/nested|gone\.ts|new\.ts/);
    if (!empty) expect(git("show", "HEAD:outside.ts")).toBe("original");
  });

  it("提交本目录全部改动包括删除，不带入外部暂存、未暂存和新文件", async () => {
    const { sub, git, outside } = fixture();
    const siblings = outside();
    expect(await workspaceGitCommit(sub, "all local", true)).toMatchObject({ ok: true });
    expect(outside()).toBe(siblings);
    expect(git("show", "HEAD:" + prefix + "change.ts")).toBe("unstaged");
    expect(git("show", "HEAD:" + prefix + "nested/new.ts")).toBe("new");
    expect(git("show", "HEAD:outside.ts")).toBe("original");
    expect(git("ls-tree", "-r", "--name-only", "HEAD")).not.toMatch(/gone\.ts|other\.ts/);
    expect(git("ls-files", "--", "packages/other.ts")).toBe("");
  });

  it("本目录无暂存时不能用目录外暂存凑出一次提交", async () => {
    const { sub, git, index } = fixture();
    git("restore", "--staged", "--", prefix);
    const before = index();
    const head = git("rev-parse", "HEAD");
    expect(await workspaceGitCommit(sub, "nothing", false)).toEqual({ ok: false, scopeError: "scope-empty" });
    expect(git("rev-parse", "HEAD")).toBe(head);
    expect(index()).toEqual(before);
  });

  it("合并尚未完成时拒绝部分提交，放弃前不改暂存区", async () => {
    const { root, sub, git, index } = fixture();
    const head = git("rev-parse", "HEAD");
    writeFileSync(path.join(root, ".git/MERGE_HEAD"), head, "utf8");
    const before = index();
    expect(await workspaceGitCommit(sub, "no merge", true)).toEqual({ ok: false, scopeError: "scope-operation" });
    expect(git("rev-parse", "HEAD")).toBe(head);
    expect(index()).toEqual(before);
    expect(existsSync(path.join(root, ".git/MERGE_HEAD"))).toBe(true);
  });

  it.each(["branch", "index", "hook"])("提交在 %s 发生变化或遭到拒绝后清理临时索引", async (change) => {
    const { root, sub, git } = fixture();
    const head = git("rev-parse", "HEAD");
    if (change === "hook") hook(root, "pre-commit", "echo blocked >&2\nexit 1");
    let snapshot = "";
    const exec = async (file: string, args: string[], options: ExecFileOptions) => {
      const result = await runGit(file, args, options);
      if (!snapshot && options.env?.GIT_INDEX_FILE && args.includes("reset")) {
        snapshot = options.env.GIT_INDEX_FILE;
        if (change === "branch") git("switch", "-qc", "another");
        if (change === "index") git("add", "outside.ts");
      }
      return result;
    };
    const result = await workspaceGitCommit(sub, "stale", false, { exec: exec as never });
    if (change === "hook") expect(result).toEqual({ ok: false, error: "blocked" });
    else expect(result).toEqual({ ok: false, scopeError: "scope-changed" });
    if (change === "index") expect(git("show", ":outside.ts")).toBe("outside unstaged");
    expect(snapshot).not.toBe("");
    expect(existsSync(path.dirname(snapshot))).toBe(false);
    expect(git("rev-parse", "HEAD")).toBe(head);
  });

  it("根目录保留普通提交语义，未暂存修改不写入", async () => {
    const { root, git } = fixture();
    expect(await workspaceGitCommit(root, "all staged", false)).toMatchObject({ ok: true });
    expect(git("show", "HEAD:outside.ts")).toBe("outside staged");
    expect(git("show", "HEAD:" + prefix + "change.ts")).toBe("staged");
    expect(git("diff", "--cached", "--name-only")).toBe("");
  });
});

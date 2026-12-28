// workspaceReview：真实临时 git 仓库的端到端用例（init→commit→改动/暂存/未跟踪）。
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { workspaceGitChangesStat, workspaceReviewFileDiff, workspaceReviewFiles } from "./workspaceReview";

let dir: string;
let plainDir: string;

const git = (args: string[]) =>
  execFileSync("git", ["-C", dir, ...args], { stdio: "pipe" }).toString();

beforeAll(() => {
  dir = mkdtempSync(path.join(tmpdir(), "ic-review-"));
  plainDir = mkdtempSync(path.join(tmpdir(), "ic-review-plain-"));
  execFileSync("git", ["init", dir], { stdio: "pipe" });
  git(["config", "user.email", "test@example.invalid"]);
  git(["config", "user.name", "test"]);
  git(["config", "core.autocrlf", "false"]);
  writeFileSync(path.join(dir, "a.ts"), "hello\nworld\n", "utf8");
  writeFileSync(path.join(dir, "gone.ts"), "tracked\n", "utf8");
  git(["add", "a.ts", "gone.ts"]);
  git(["commit", "-m", "init"]);
});

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
  rmSync(plainDir, { recursive: true, force: true });
});

describe("workspaceReviewFiles", () => {
  it("非 Git 仓库 → null（面板空态）", async () => {
    expect(await workspaceReviewFiles(plainDir, "unstaged")).toBeNull();
  });

  it("未暂存：列出已跟踪修改与未跟踪新文件（含行数）", async () => {
    writeFileSync(path.join(dir, "a.ts"), "hello\nworld2\n", "utf8"); // 1+ 1-
    writeFileSync(path.join(dir, "新建.md"), "一\n二\n三\n", "utf8"); // 未跟踪 3 行
    const result = await workspaceReviewFiles(dir, "unstaged");
    expect(result).not.toBeNull();
    const modified = result!.files.find((f) => f.path === "a.ts");
    expect(modified).toMatchObject({ additions: 1, deletions: 1 });
    expect(modified?.mtime).toBe(statSync(path.join(dir, "a.ts")).mtimeMs);
    const untracked = result!.files.find((f) => f.path === "新建.md");
    expect(untracked).toMatchObject({ additions: 3, deletions: 0, untracked: true });
    expect(untracked?.mtime).toBe(statSync(path.join(dir, "新建.md")).mtimeMs);
  });

  it("已暂存：只列 index 相对 HEAD 的改动", async () => {
    writeFileSync(path.join(dir, "b.ts"), "x\n", "utf8");
    git(["add", "b.ts"]); // 暂存新文件
    const staged = await workspaceReviewFiles(dir, "staged");
    expect(staged!.files.map((f) => f.path)).toContain("b.ts");
    expect(staged!.files.find((f) => f.path === "b.ts")?.mtime).toBe(statSync(path.join(dir, "b.ts")).mtimeMs);
    // 未跟踪文件不进已暂存作用域
    expect(staged!.files.some((f) => f.untracked)).toBe(false);
  });

  it("已暂存删除的文件 stat 失败时仍返回条目，但不带 mtime", async () => {
    git(["rm", "gone.ts"]);
    const staged = await workspaceReviewFiles(dir, "staged");
    const deleted = staged!.files.find((f) => f.path === "gone.ts");
    expect(deleted).toMatchObject({ additions: 0, deletions: 1 });
    expect(deleted).not.toHaveProperty("mtime");
    expect(await workspaceReviewFileDiff(dir, "staged", "gone.ts")).toMatchObject({
      kind: "patch", patch: expect.stringContaining("-tracked"),
    });
  });

  it("纯改名保留新旧路径，补丁不伪造新增行", async () => {
    git(["mv", "a.ts", "renamed.ts"]);
    try {
      const files = (await workspaceReviewFiles(dir, "staged"))!.files;
      expect(files).toContainEqual(expect.objectContaining({
        path: "renamed.ts", previousPath: "a.ts", additions: 0, deletions: 0,
      }));
      expect(await workspaceReviewFileDiff(dir, "staged", "renamed.ts")).toMatchObject({
        kind: "patch", patch: expect.stringContaining("rename from a.ts\nrename to renamed.ts"),
      });
    } finally {
      git(["mv", "renamed.ts", "a.ts"]);
    }
  });
});

describe("审查范围与实际文件一致", () => {
  it("空仓递归列出新目录，遵循忽略规则，保留特殊字符并限制预览读取", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "ic-review-new-"));
    try {
      execFileSync("git", ["init", root], { stdio: "pipe" });
      execFileSync("git", ["-C", root, "config", "status.showUntrackedFiles", "no"], { stdio: "pipe" });
      mkdirSync(path.join(root, "新增", "deep"), { recursive: true });
      writeFileSync(path.join(root, ".git", "info", "exclude"), "*.private\n", "utf8");
      const rel = "新增/deep/[1] a.ts";
      writeFileSync(path.join(root, rel), "one\ntwo\n", "utf8");
      writeFileSync(path.join(root, "新增/deep/ignored.private"), "omitted\n", "utf8");
      writeFileSync(path.join(root, "新增/large"), "x".repeat(300_000), "utf8");
      const entries = (await workspaceReviewFiles(root, "unstaged"))?.files;
      expect(entries?.map((file) => file.path).sort()).toEqual([rel, "新增/large"]);
      expect(entries?.find((file) => file.path === rel)).toMatchObject({ untracked: true, additions: 2 });
      expect(await workspaceReviewFileDiff(root, "unstaged", rel)).toEqual({ kind: "untracked", text: "one\ntwo\n" });
      expect(await workspaceReviewFileDiff(root, "unstaged", "新增/deep/ignored.private")).toBeNull();
      const large = await workspaceReviewFileDiff(root, "unstaged", "新增/large");
      expect(large?.kind === "untracked" && large.text.length).toBe(256_000);
      expect(await workspaceGitChangesStat(root)).toMatchObject({ changedFiles: 2, stagedFiles: 0, unstagedFiles: 2 });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("子目录工作区按局部路径查看混合暂存和改名，不混入其他目录，不写索引", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "ic-review-scope-"));
    const run = (...args: string[]) => execFileSync("git", ["-C", root, ...args], { stdio: "pipe" });
    try {
      run("init");
      run("config", "core.autocrlf", "false");
      const sub = path.join(root, "module");
      mkdirSync(sub);
      writeFileSync(path.join(root, "outside"), "outside\n", "utf8");
      writeFileSync(path.join(sub, "old.ts"), "1\n2\n3\n4\n5\n", "utf8");
      writeFileSync(path.join(sub, "dupe1.ts"), "other\n", "utf8");
      run("add", ".");
      run("-c", "user.name=test", "-c", "user.email=test@example.invalid", "commit", "-m", "fixture");
      const rel = "dupe[1].ts";
      run("mv", "module/old.ts", "module/" + rel);
      writeFileSync(path.join(sub, rel), "1\n2\n3\n4\n6\n", "utf8");
      writeFileSync(path.join(root, "outside"), "outside staged\n", "utf8");
      run("add", "-A");
      writeFileSync(path.join(sub, rel), "1\n2\n3\n4\n7\n", "utf8");
      writeFileSync(path.join(sub, "dupe1.ts"), "unrelated\n", "utf8");
      writeFileSync(path.join(root, "outside"), "outside unstaged\n", "utf8");
      writeFileSync(path.join(sub, "new.txt"), "only here\n", "utf8");
      const index = readFileSync(path.join(root, ".git", "index"));
      const staged = await workspaceReviewFiles(sub, "staged");
      expect(staged?.files).toEqual([expect.objectContaining({ path: rel, previousPath: "old.ts", additions: 1, deletions: 1 })]);
      const unstaged = await workspaceReviewFiles(sub, "unstaged");
      expect(unstaged?.files.map((file) => file.path).sort()).toEqual(["dupe1.ts", rel, "new.txt"]);
      expect(await workspaceReviewFileDiff(sub, "staged", rel)).toMatchObject({
        kind: "patch", patch: expect.stringMatching(/rename from old\.ts[\s\S]*-5\n\+6/),
      });
      const local = await workspaceReviewFileDiff(sub, "unstaged", rel);
      expect(local).toMatchObject({ kind: "patch", patch: expect.stringContaining("-6\n+7") });
      expect(local?.kind === "patch" && local.patch).not.toContain("unrelated");
      expect(await workspaceReviewFileDiff(sub, "unstaged", "new.txt")).toMatchObject({ text: "only here\n" });
      expect(await workspaceGitChangesStat(sub)).toMatchObject({ changedFiles: 3, stagedFiles: 1, unstagedFiles: 3 });
      expect(readFileSync(path.join(root, ".git", "index"))).toEqual(index);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 30_000);

  it("不读取目录链接指向的外部文件或内部仓库数据", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "ic-review-links-"));
    const other = mkdtempSync(path.join(tmpdir(), "ic-review-other-"));
    try {
      execFileSync("git", ["init", root], { stdio: "pipe" });
      writeFileSync(path.join(other, "sample"), "outside\n", "utf8");
      symlinkSync(other, path.join(root, "link"), process.platform === "win32" ? "junction" : "dir");
      for (const rel of ["link/sample", ".git/config", ".", "link/../.git/config"]) {
        expect(await workspaceReviewFileDiff(root, "unstaged", rel)).toBeNull();
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
      rmSync(other, { recursive: true, force: true });
    }
  });
});

describe("workspaceReviewFileDiff", () => {
  it("已跟踪修改返回 unified patch 文本", async () => {
    const diff = await workspaceReviewFileDiff(dir, "unstaged", "a.ts");
    expect(diff?.kind).toBe("patch");
    if (diff?.kind === "patch") {
      expect(diff.patch).toContain("@@");
      expect(diff.patch).toContain("-world");
      expect(diff.patch).toContain("+world2");
    }
  });

  it("未跟踪文件返回全文（kind: untracked）", async () => {
    const diff = await workspaceReviewFileDiff(dir, "unstaged", "新建.md");
    expect(diff).toEqual({ kind: "untracked", text: "一\n二\n三\n" });
  });

  it("已暂存作用域下的未跟踪文件 → null", async () => {
    expect(await workspaceReviewFileDiff(dir, "staged", "新建.md")).toBeNull();
  });

  it("路径越界（..）与非仓库 → null", async () => {
    expect(await workspaceReviewFileDiff(dir, "unstaged", "../outside.ts")).toBeNull();
    expect(await workspaceReviewFileDiff(plainDir, "unstaged", "a.ts")).toBeNull();
  });
});

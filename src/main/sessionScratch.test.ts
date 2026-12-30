import { afterAll, describe, expect, it } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { allocateSessionScratchDir, ensureSessionScratchDir, projectRootForRules, removeSessionScratchDir, sessionScratchDir } from "./sessionScratch";

const homes: string[] = [];
afterAll(() => {
  for (const home of homes) {
    try {
      rmSync(home, { recursive: true, force: true });
    } catch {
      // 测试临时目录清理尽力而为。
    }
  }
});

describe("sessionScratchDir", () => {
  it("落在 <home>/.innocence/tmp/<sessionId>", () => {
    expect(sessionScratchDir("sess_abc123", path.join("C:", "Users", "u"))).toBe(
      path.join("C:", "Users", "u", ".innocence", "tmp", "sess_abc123"),
    );
  });

  it("拒绝可能越出 tmp 命名空间的 id", () => {
    expect(sessionScratchDir("../evil", "h")).toBeUndefined();
    expect(sessionScratchDir("a/b", "h")).toBeUndefined();
    expect(sessionScratchDir("..", "h")).toBeUndefined();
    expect(sessionScratchDir("", "h")).toBeUndefined();
    expect(sessionScratchDir("sess:1", "h")).toBeUndefined();
  });
});

describe("ensureSessionScratchDir", () => {
  it("递归创建目录且幂等", async () => {
    const home = mkdtempSync(path.join(os.tmpdir(), "scratch-home-"));
    homes.push(home);
    const dir = await ensureSessionScratchDir("sess_x1", home);
    expect(dir).toBe(path.join(home, ".innocence", "tmp", "sess_x1"));
    expect(existsSync(dir!)).toBe(true);
    await expect(ensureSessionScratchDir("sess_x1", home)).resolves.toBe(dir);
  });

  it("不安全 id 不触碰文件系统", async () => {
    const home = mkdtempSync(path.join(os.tmpdir(), "scratch-home-"));
    homes.push(home);
    await expect(ensureSessionScratchDir("../escape", home)).resolves.toBeUndefined();
    expect(existsSync(path.join(home, ".innocence"))).toBe(false);
  });
});

describe("removeSessionScratchDir", () => {
  it("递归移除该会话的暂存目录", async () => {
    const home = mkdtempSync(path.join(os.tmpdir(), "scratch-home-"));
    homes.push(home);
    const dir = await ensureSessionScratchDir("sess_gone", home);
    writeFileSync(path.join(dir!, "artifact.txt"), "x", "utf8");
    await removeSessionScratchDir("sess_gone", home);
    expect(existsSync(dir!)).toBe(false);
    // 同级会话目录不受影响
    const keep = await ensureSessionScratchDir("sess_keep", home);
    expect(existsSync(keep!)).toBe(true);
  });

  it("不安全或不存在的 id 静默无操作", async () => {
    const home = path.join(os.tmpdir(), "scratch-nope");
    await expect(removeSessionScratchDir("../evil", home)).resolves.toBeUndefined();
    await expect(removeSessionScratchDir("sess_missing", home)).resolves.toBeUndefined();
  });
});

it("分配新后台工作区不得复用旧目录或逃出命名空间", () => {
  const home = mkdtempSync(path.join(os.tmpdir(), "scratch-home-"));
  homes.push(home);
  expect(() => allocateSessionScratchDir("../elsewhere", home)).toThrow();
  const root = allocateSessionScratchDir("new", home);
  expect(root).toBe(sessionScratchDir("new", home));
  writeFileSync(path.join(root, "keep.txt"), "keep", "utf8");
  expect(() => allocateSessionScratchDir("new", home)).toThrow();
  expect(existsSync(path.join(root, "keep.txt"))).toBe(true);
});

it.each([".innocence", ".innocence/tmp"])("分配前拒绝被重定向的父目录 %s，外部目录保持为空", (segment) => {
  const home = mkdtempSync(path.join(os.tmpdir(), "scratch-home-"));
  const outside = mkdtempSync(path.join(os.tmpdir(), "scratch-outside-"));
  homes.push(home, outside);
  const link = path.join(home, segment);
  mkdirSync(path.dirname(link), { recursive: true });
  symlinkSync(outside, link, process.platform === "win32" ? "junction" : "dir");
  expect(() => allocateSessionScratchDir("new", home)).toThrow();
  expect(existsSync(path.join(outside, "tmp"))).toBe(false);
  expect(existsSync(path.join(outside, "new"))).toBe(false);
});

it("绑定会话与其分支均不能往临时工作区保存项目规则，其他项目保持可用", () => {
  const home = mkdtempSync(path.join(os.tmpdir(), "scratch-home-"));
  homes.push(home);
  const root = allocateSessionScratchDir("s", home);
  expect(projectRootForRules(root, home)).toBeUndefined();
  expect(projectRootForRules(path.join(root, "project"), home)).toBeUndefined();
  expect(projectRootForRules("", home)).toBeUndefined();
  const other = path.join(home, ".innocence", "tmp-project");
  mkdirSync(other);
  expect(projectRootForRules(other, home)).toBe(other);
  const alias = path.join(home, "project-alias");
  symlinkSync(root, alias, process.platform === "win32" ? "junction" : "dir");
  expect(projectRootForRules(alias, home)).toBeUndefined();
});

it("未绑定会话仍在使用的临时内容不会随另一记录删除，无引用后保持原清理行为", async () => {
  const home = mkdtempSync(path.join(os.tmpdir(), "scratch-home-"));
  homes.push(home);
  const root = allocateSessionScratchDir("job", home);
  const child = path.join(root, "project");
  mkdirSync(child);
  const keep = path.join(child, "owned.txt");
  writeFileSync(keep, "owned", "utf8");
  await removeSessionScratchDir("job", home, { others: () => [{ workspaceRoot: child }] });
  expect(existsSync(keep)).toBe(true);
  await removeSessionScratchDir("job", home, { others: () => [] });
  expect(existsSync(root)).toBe(false);
});

it("已绑定空目录仅在不再共用时移除，非空目录保留", async () => {
  const home = mkdtempSync(path.join(os.tmpdir(), "scratch-home-"));
  homes.push(home);
  const root = allocateSessionScratchDir("job", home);
  await removeSessionScratchDir("job", home, { workspaceRoot: root, others: () => [{ workspaceRoot: root }] });
  expect(existsSync(root)).toBe(true);
  await removeSessionScratchDir("job", home, { workspaceRoot: root, others: () => [] });
  expect(existsSync(root)).toBe(false);
});

import { execFile } from "node:child_process";
import { constants } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createExecutionScope, type ToolContext } from "@innocenceharness/harness-tools";
import { createEditTool, createWriteTool, type FsPluginConfig } from "@innocenceharness/tools-fs";
import { TURN_REVIEW_MAX_FILE_BYTES, TURN_REVIEW_MAX_FILES, type TurnReviewRecord } from "@innocenceharness/task-workspace";
import type { RunSummary } from "@innocenceharness/harness-electron";
import { createTurnReviewCapture } from "./turnReviewCapture";
import { captureExclusions } from "./turnReviewCapturePaths";

let root: string;
let records: TurnReviewRecord[];
let observer: ReturnType<typeof createTurnReviewCapture>;
const exec = promisify(execFile);
const ok: RunSummary = { turns: 1, finalText: "", aborted: false, completion: { aborted: false, finishReason: "stop" } };
const text = (bytes: Uint8Array | null) => bytes && Buffer.from(bytes).toString("utf8");

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), "turn-capture-"));
  vi.spyOn(os, "homedir").mockReturnValue(path.join(root, "home"));
  records = [];
  observer = createTurnReviewCapture(async (record) => { records.push(record); });
});
afterEach(async () => {
  vi.restoreAllMocks();
  await fs.rm(root, { recursive: true, force: true });
});

function scope(turnId = "turn", sessionId = "s") {
  return { sessionId, routeId: "main", turnId, workspaceRoot: root, signal: new AbortController().signal };
}

function context(tool: string, sessionId = "s", parentInvocationId?: string): ToolContext {
  return {
    workspaceRoot: root, signal: new AbortController().signal, log: () => {},
    scope: createExecutionScope(tool, undefined, { sessionId, routeId: "main", parentInvocationId }),
  };
}

function write(target: string, content: string, ctx = context("Write")) {
  return createWriteTool(observer).execute({ path: target, content }, ctx);
}

function edit(target: string, old: string, next: string) {
  return createEditTool(undefined, observer).execute(
    { path: target, old_string: old, new_string: next }, context("Edit"),
  );
}

async function capture(action: () => Promise<unknown>): Promise<TurnReviewRecord> {
  await observer.runWithTurn(scope(), async () => { await action(); return ok; });
  return records.at(-1)!;
}

describe("逐轮增量文件记录", () => {
  it("以受管目录、缓存或别名为工作区时，捕获不读取原文也不记录工具新内容", async () => {
    const data = path.join(root, "custom-data");
    const cache = path.join(root, "browser");
    observer = createTurnReviewCapture(async (record) => { records.push(record); }, {
      dataRoot: () => data, cacheRoot: () => cache,
    });
    const tasks = path.join(data, "tasks");
    await fs.mkdir(tasks, { recursive: true });
    await fs.symlink(tasks, path.join(root, "alias"), "junction");
    const open = vi.spyOn(fs, "open");
    for (const dir of [path.join(tasks, "tasks/id"), path.join(root, "alias/tasks/id"), path.join(cache, "profile"),
      path.join(root, "home", ".innocence", "tmp", "other")]) {
      await fs.mkdir(dir, { recursive: true });
      await fs.writeFile(path.join(dir, "task.json"), "secret", "utf8");
      await observer.runWithTurn({ ...scope(), workspaceRoot: dir }, async () => {
        const result = await write("task.json", "private", { ...context("Write"), workspaceRoot: dir });
        expect(result.isError).toBeFalsy();
        return ok;
      });
      expect(records.at(-1)).toMatchObject({ files: [], issues: ["ignored"] });
    }
    // 文件工具自身使用仅写句柄。捕获端仍不得以可读方式打开原件。
    expect(open).toHaveBeenCalledTimes(4);
    for (const [, flags] of open.mock.calls) {
      expect(typeof flags).toBe("number");
      expect(Number(flags) & (constants.O_WRONLY | constants.O_RDWR)).toBe(constants.O_WRONLY);
    }
    expect(JSON.stringify(records)).not.toContain("secret");
    expect(JSON.stringify(records)).not.toContain("private");
  });

  it("父项目只排除受保护子路径，数据根改变后的轮末复查也不保留受管项", async () => {
    let data = path.join(root, "custom");
    observer = createTurnReviewCapture(async (record) => { records.push(record); }, {
      dataRoot: () => data, cacheRoot: () => path.join(root, "browser"),
    });
    const result = await capture(async () => {
      await write("custom/sessions/2026/private.jsonl", "skip");
      await write("custom/transcripts/id.jsonl", "skip");
      await write("custom/tasks/tasks/id/task.json", "skip");
      await write("custom/workbench/id/file", "skip");
      await write("custom/workspace/readme", "visible");
      await write("browser/ordinary.txt", "skip");
      await write("new-root/turn-review/obj", "became private");
      await write("custom/tasks-other/demo", "visible");
      data = path.join(root, "new-root");
    });
    expect(result.files.map((file) => file.path)).toEqual(["custom/workspace/readme", "custom/tasks-other/demo"]);
    expect(result.issues).toEqual(["ignored"]);
  });

  it("保留真实无项目会话自己的暂存区，不能从其上级或其他会话捕获", async () => {
    const workspaceRoot = path.join(root, "home", ".innocence", "tmp", "s");
    await fs.mkdir(workspaceRoot, { recursive: true });
    observer = createTurnReviewCapture(async (record) => { records.push(record); }, { dataRoot: () => path.join(root, "custom") });
    for (const sessionId of ["s", "other"]) {
      await observer.runWithTurn({ ...scope("turn", sessionId), workspaceRoot }, async () => {
        await write("x.txt", sessionId, { ...context("Write", sessionId), workspaceRoot });
        return ok;
      });
    }
    expect(records[0].files.map((file) => file.path)).toEqual(["x.txt"]);
    expect(records[1]).toMatchObject({ files: [], issues: ["ignored"] });
  });

  it("保存首个原始字节和实际末值，连续写合并来源，净零不列入", async () => {
    const before = "\uFEFFone\r\ntwo\r\n";
    await fs.writeFile(path.join(root, "file.txt"), before, "utf8");
    await fs.writeFile(path.join(root, "same"), "unchanged", "utf8");
    await fs.writeFile(path.join(root, "empty"), "", "utf8");
    const record = await capture(async () => {
      await write("file.txt", "first\r\nline\r\n");
      await edit("./file.txt", "first", "second");
      await edit("file.txt", "line", "last");
      await write("same", "different");
      await write("same", "unchanged");
      await write("empty", "content");
      await write("sub/新增.txt", "created");
    });
    expect(record).toMatchObject({
      sessionId: "s", turnId: "turn", routeId: "main", workspaceRoot: await fs.realpath(root), issues: [],
    });
    expect(record.files.map((item) => [item.path, item.sources, text(item.before), text(item.after)])).toEqual([
      ["file.txt", ["write", "edit"], before, "second\r\nlast\r\n"],
      ["empty", ["write"], "", "content"],
      ["sub/新增.txt", ["write"], null, "created"],
    ]);
    expect(record).not.toHaveProperty("signal");
  });

  it("同一路径跨轮重新确定起点，含有零字节的原文不丢失", async () => {
    await fs.writeFile(path.join(root, "a"), new Uint8Array([0, 255, 2]));
    for (const turnId of ["first", "second"]) {
      await observer.runWithTurn(scope(turnId), async () => { await write("a", turnId); return ok; });
    }
    expect(records.map((row) => row.turnId)).toEqual(["first", "second"]);
    expect(Array.from(records[0].files[0].before!)).toEqual([0, 255, 2]);
    expect(text(records[1].files[0].before)).toBe("first");
  });

  it("写入间手改、轮末手改与删除均排除，其他路径仍保留", async () => {
    const record = await capture(async () => {
      await write("gap", "first");
      await fs.writeFile(path.join(root, "gap"), "manual", "utf8");
      await write("gap", "last");
      await write("gap", "retry");
      await write("late", "x");
      await fs.writeFile(path.join(root, "late"), "manual", "utf8");
      await write("removed", "x");
      await fs.rm(path.join(root, "removed"));
      await write("kept", "ok");
    });
    expect(record.files.map((item) => item.path)).toEqual(["kept"]);
    expect(record.issues).toContain("changed");
  });

  it("跳过元数据、依赖、输出、凭证、联接及工作区外部目标，不把未捕获的写入记为新增", async () => {
    const base = path.join(root, "app");
    await fs.mkdir(base);
    const outside = path.join(root, "external");
    await fs.mkdir(outside);
    await fs.symlink(outside, path.join(base, "link"), "junction");
    const targets = ["nested/.GiT/index", "node_modules/data", "out/build", "dist/data", ".env.dev",
      "secrets.json", "credential.key", ".ssh/config", ".innocence/settings", "link/notes", "../external/outside"];
    await observer.runWithTurn({ ...scope(), workspaceRoot: base }, async () => {
      for (const target of targets) {
        const settle = await observer.observeWrite({
          ...context("Write"), workspaceRoot: base, source: "write", target: path.resolve(base, target), content: "x",
        });
        await fs.mkdir(path.dirname(path.resolve(base, target)), { recursive: true });
        await fs.writeFile(path.resolve(base, target), "x", "utf8");
        await settle?.(true);
      }
      return ok;
    });
    expect(records[0].files).toEqual([]);
    expect(records[0].issues).toContain("ignored");
    expect(JSON.stringify(records)).not.toContain("credential.key");
  });

  it("只读检查忽略规则，已跟踪的同模式文件仍记录，索引字节不变", async () => {
    const git = async (...args: string[]) => exec("git", args, { cwd: root, windowsHide: true });
    await git("init");
    await fs.writeFile(path.join(root, "tracked.tmp"), "before", "utf8");
    await git("add", "tracked.tmp");
    await fs.writeFile(path.join(root, ".gitignore"), "*.tmp\ncache-data/\n", "utf8");
    const index = path.join(root, ".git/index");
    const initial = await fs.readFile(index);
    const record = await capture(async () => {
      await write("tracked.tmp", "after");
      await write("private.tmp", "private");
      await write("cache-data/sub/file", "ignored");
      await write("other.txt", "ok");
    });
    expect(record.files.map((file) => file.path)).toEqual(["tracked.tmp", "other.txt"]);
    expect(record.issues).toContain("ignored");
    expect(await fs.readFile(index)).toEqual(initial);
  });

  it("批量核实一百个路径，含空格、中文和短横线开头的忽略项", async () => {
    await exec("git", ["init"], { cwd: root, windowsHide: true });
    await fs.writeFile(path.join(root, ".gitignore"), "*.tmp\n", "utf8");
    const paths = Array.from({ length: 100 }, (_, i) => `-输入 ${i}.${i % 5 === 0 ? "tmp" : "txt"}`);
    const ignored = await captureExclusions(root, paths);
    expect([...ignored.keys()]).toEqual(paths.filter((item) => item.endsWith(".tmp")));
  });

  it("核实轮末规则变化，排除后来被忽略的路径而不影响其他已确认路径", async () => {
    await exec("git", ["init"], { cwd: root, windowsHide: true });
    const record = await capture(async () => {
      await write("visible", "content");
      await write("private.txt", "one");
      await write("private.txt", "two");
      await fs.writeFile(path.join(root, ".gitignore"), "private.txt\n", "utf8");
    });
    expect(record.files.map((file) => file.path)).toEqual(["visible"]);
    expect(record.issues).toContain("ignored");
  });

  it.each(["first", "finish"])("仓库忽略工具缺失时不保留候选正文 %s", async (when) => {
    await exec("git", ["init"], { cwd: root, windowsHide: true });
    await fs.writeFile(path.join(root, "a.local"), "private");
    await fs.writeFile(path.join(root, ".gitignore"), "*.local\n");
    const hidden = path.join(root, "empty");
    await fs.mkdir(hidden);
    const hide = () => vi.stubEnv("PATH", hidden);
    try {
      if (when === "first") hide();
      const result = await capture(async () => {
        await write("a.local", "updated");
        await write("other.txt", "other data");
        if (when === "finish") hide();
      });
      expect(result.issues).toContain("unverified");
      expect(result.files).toEqual([]);
      expect(await fs.readFile(path.join(root, "a.local"), "utf8")).toBe("updated");
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("按最近仓库分组核对嵌套忽略，轮末重新识别新建仓库", async () => {
    const nested = path.join(root, "sub");
    await fs.mkdir(nested);
    await exec("git", ["init"], { cwd: nested, windowsHide: true });
    await fs.writeFile(path.join(nested, ".gitignore"), "*.local\n");
    const result = await capture(async () => {
      await write("sub/a.local", "hidden nested");
      await write("sub/visible.txt", "visible");
      await write("new.local", "hidden at end");
      await write("ordinary.txt", "ok");
      await exec("git", ["init"], { cwd: root, windowsHide: true });
      await fs.writeFile(path.join(root, ".gitignore"), "*.local\n");
    });
    expect(result.files.map((item) => item.path)).toEqual(["sub/visible.txt", "ordinary.txt"]);
    expect(result.issues).toEqual(["ignored"]);
  });

  it("每轮限制分别计算首个写前和最后写后字节，不因中间版本重复扣减", async () => {
    const block = "x".repeat(TURN_REVIEW_MAX_FILE_BYTES);
    for (const file of ["a", "b"]) await fs.writeFile(path.join(root, file), block, "utf8");
    const record = await capture(async () => {
      await write("a", "one");
      await write("a", "z".repeat(TURN_REVIEW_MAX_FILE_BYTES));
      await write("b", "y".repeat(TURN_REVIEW_MAX_FILE_BYTES));
      await write("overflow", "x");
    });
    expect(record.files.map((file) => file.path)).toEqual(["a", "b"]);
    expect(record.issues).toEqual(["limit"]);
  });

  it("超限旧文件与超限写入都不会降为新增，单轮文件数有界", async () => {
    const large = "x".repeat(TURN_REVIEW_MAX_FILE_BYTES + 1);
    await fs.writeFile(path.join(root, "large"), large, "utf8");
    const limited = await capture(async () => {
      await write("large", "x");
      await write("new", large);
      await write("new", "later");
    });
    expect(limited.files).toEqual([]);
    expect(limited.issues).toContain("limit");
    const bounded = await capture(async () => {
      for (let i = 0; i < TURN_REVIEW_MAX_FILES + 2; i++) await write(`${i}.txt`, "x");
    });
    expect(bounded.files).toHaveLength(TURN_REVIEW_MAX_FILES);
    expect(bounded.issues).toContain("limit");
  });

  it("跨会话并发、迟到子代理、旧轮尾部回调与外部工具不串入新轮", async () => {
    let proceed!: () => void;
    const start = new Promise<void>((resolve) => { proceed = resolve; });
    let late!: Promise<unknown>;
    await write("unrelated", "outside");
    await observer.runWithTurn(scope("old"), async () => {
      late = start.then(() => write("late", "old"));
      await write("child", "not main", context("Write", "s", "parent"));
      return ok;
    });
    await Promise.all(["s", "other"].map((id) => observer.runWithTurn(scope("new", id), async () => {
      proceed();
      await late;
      await write(`${id}.txt`, "value", context("Write", id));
      return ok;
    })));
    expect(records[0].files).toEqual([]);
    for (const record of records.slice(1)) expect(record.files.map((row) => row.path)).toEqual([`${record.sessionId}.txt`]);
  });

  it("失败、重叠写入和非预期落盘字节不能冒充已核实结果", async () => {
    const intent = (file: string): Parameters<NonNullable<FsPluginConfig["observeWrite"]>>[0] => ({
      source: "write", scope: context("Write").scope, workspaceRoot: root, target: path.join(root, file), content: "expected",
    });
    const record = await capture(async () => {
      const failed = await observer.observeWrite(intent("failed"));
      await failed?.(false);
      const first = await observer.observeWrite(intent("concurrent"));
      const second = await observer.observeWrite(intent("concurrent"));
      await fs.writeFile(path.join(root, "concurrent"), "expected", "utf8");
      await first?.(true);
      await second?.(true);
      const external = await observer.observeWrite(intent("foreign"));
      await fs.writeFile(path.join(root, "foreign"), "different", "utf8");
      await external?.(true);
    });
    expect(record.files).toEqual([]);
    expect(record.issues).toContain("changed");
  });

  it("已执行的写入在中断时标记，存储失败不重复原调用、不遮蔽原始错误", async () => {
    const save = vi.fn(async (record: TurnReviewRecord) => { records.push(record); throw new Error("private-save"); });
    observer = createTurnReviewCapture(save);
    const run = vi.fn(async () => { await write("a.txt", "captured"); throw new Error("model failed"); });
    await expect(observer.runWithTurn(scope(), run)).rejects.toThrow("model failed");
    expect(run).toHaveBeenCalledOnce();
    expect(save).toHaveBeenCalledOnce();
    expect(records[0].files[0].path).toBe("a.txt");
    expect(records[0].issues).toContain("interrupted");
    expect(await observer.runWithTurn(scope("normal"), async () => ok)).toBe(ok);
  });
});


it.runIf(process.platform === "win32")("同一文件跨短目录和扩展盘符写入，按一条相对路径审查", async () => {
  const canonical = await fs.realpath(root);
  const relative = "目录/文档.txt";
  const original = path.join(canonical, relative);
  await fs.mkdir(path.dirname(original), { recursive: true });
  await fs.writeFile(original, "before\r\n", "utf8");
  for (const [i, runtimeRoot] of [root, path.toNamespacedPath(canonical)].entries()) {
    const alias = i ? original : path.toNamespacedPath(original);
    const current = "target " + i + "\r\n";
    await observer.runWithTurn({ ...scope("turn-" + i), workspaceRoot: runtimeRoot }, async () => {
      const written = await write(alias, "interim\r\n", { ...context("Write"), workspaceRoot: runtimeRoot });
      expect(written.isError).not.toBe(true);
      const edited = await createEditTool(undefined, observer).execute(
        { path: relative, old_string: "interim", new_string: current.trim() },
        { ...context("Edit"), workspaceRoot: runtimeRoot },
      );
      expect(edited.isError).not.toBe(true);
      return ok;
    });
    const row = records.at(-1)!;
    expect(row.issues).toEqual([]);
    expect(row.files).toHaveLength(1);
    expect(row.files[0]).toMatchObject({ path: relative, sources: ["write", "edit"] });
    expect(text(row.files[0].before)).toBe(i ? "target 0\r\n" : "before\r\n");
    expect(text(row.files[0].after)).toBe(current);
    expect(await fs.readFile(original, "utf8")).toBe(current);
  }
});

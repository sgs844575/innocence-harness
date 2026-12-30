import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createExecutionScope, type ToolContext } from "@innocenceharness/harness-tools";
import { createBashTool, runCommand, subscribeShellTranscript, type ShellTranscriptEvent } from "../src";

const windows = process.platform === "win32";
const configured = windows
  ? { file: process.env.ComSpec || "cmd.exe", args: ["/d", "/s", "/c"] }
  : { file: "/bin/sh", args: ["-c"] };

let root: string;
let events: ShellTranscriptEvent[];
let unsubscribe: () => void;

beforeEach(async () => {
  root = await mkdtemp(path.join(await realpath(tmpdir()), "shell (test) "));
  events = [];
  unsubscribe = subscribeShellTranscript(event => events.push(event));
});
afterEach(async () => {
  unsubscribe();
  await rm(root, { recursive: true, force: true, maxRetries: 3 });
});

function context(signal = new AbortController().signal): ToolContext {
  return { workspaceRoot: root, signal, scope: createExecutionScope("Bash"), log: () => {} };
}

const record = [
  'const fs = require("node:fs");',
  'fs.appendFileSync("calls", "once\\n");',
  'process.stdout.write(JSON.stringify({ cwd: process.cwd(), args: process.argv.slice(2) }));',
].join("\n");

describe("工作区命令执行", () => {
  it.each(["configured", "default"])("%s 保留引号、连接符和多字节参数，并仅执行获准的原始命令一次", async mode => {
    await writeFile(path.join(root, "record (value).cjs"), record, "utf8");
    const command = '"' + process.execPath + '" "record (value).cjs" "one (two)" "left & echo right" "" "中文"';
    const tool = createBashTool(mode === "configured" ? { commandShell: configured } : {});
    const ctx = context();
    expect(await tool.permissionResource({ command }, ctx)).toMatchObject({ scope: command });
    const result = await tool.execute({ command }, ctx);
    expect(result.isError, result.content).toBe(false);
    const parsed = JSON.parse(result.content);
    expect(parsed.args).toEqual(["one (two)", "left & echo right", "", "中文"]);
    expect(await realpath(parsed.cwd)).toBe(root);
    expect(await readFile(path.join(root, "calls"), "utf8")).toEqual("once\n");
    expect(events[0]).toMatchObject({ type: "started", command });
    expect(events.at(-1)).toMatchObject({ type: "completed", exitCode: 0, timedOut: false });
  });

  it.runIf(windows)("扩展盘符起点下使用精确指定的正斜杠解释器路径和大小写变体", async () => {
    await writeFile(path.join(root, "record (value).cjs"), record, "utf8");
    const command = '"' + process.execPath + '" "record (value).cjs" "a b"';
    const result = await runCommand({
      command, cwd: path.toNamespacedPath(root),
      commandShell: { file: configured.file.replaceAll("\\", "/"), args: ["/D", "/S", "/C"] },
    });
    expect(result.exitCode, result.stderr).toBe(0);
    expect(await realpath(JSON.parse(result.stdout).cwd)).toBe(root);
    expect(JSON.parse(result.stdout).args).toEqual(["a b"]);
    expect(await readFile(path.join(root, "calls"), "utf8")).toBe("once\n");
  });

  it("自定义解释器直接收到一个未转写的参数，运行在同一工作区", async () => {
    const command = 'process.stdout.write(JSON.stringify([process.cwd(), "a & b"]))';
    const result = await runCommand({
      command, cwd: path.toNamespacedPath(root), commandShell: { file: process.execPath, args: ["-e"] },
    });
    expect(result.exitCode, result.stderr).toBe(0);
    const [dir, text] = JSON.parse(result.stdout);
    expect(await realpath(dir)).toBe(root);
    expect(text).toBe("a & b");
  });

  it.runIf(windows)("显式 powershell 使用其自身的调用语法和原样参数", async () => {
    await writeFile(path.join(root, "record (value).cjs"), record, "utf8");
    const command = "& '" + process.execPath.replaceAll("'", "''") + "' 'record (value).cjs' 'a & b'";
    const result = await runCommand({
      command, cwd: path.toNamespacedPath(root),
      commandShell: { file: "powershell.exe", args: ["-NoProfile", "-Command"] },
    });
    expect(result.exitCode, result.stderr).toBe(0);
    const parsed = JSON.parse(result.stdout);
    expect(parsed.args).toEqual(["a & b"]);
    expect(await realpath(parsed.cwd)).toBe(root);
    expect(await readFile(path.join(root, "calls"), "utf8")).toBe("once\n");
  });

  it("无输出的非零退出显示真实退出码", async () => {
    const tool = createBashTool({ commandShell: configured });
    const result = await tool.execute({ command: windows ? "exit /b 7" : "exit 7" }, context());
    expect(result.isError).toBe(true);
    expect(result.content).toContain("7");
    expect(result.content).not.toContain("退出码 0");
    expect(events.at(-1)).toMatchObject({ type: "completed", exitCode: 7, timedOut: false });
  });

  it("收到命令时已中止，不产生文件副作用，回执成对", async () => {
    const tool = createBashTool({ commandShell: { file: process.execPath, args: ["-e"] } });
    const result = await tool.execute({ command: record }, context(AbortSignal.abort()));
    expect(result.isError).toBe(true);
    expect(result.outcome).toBe("aborted");
    await expect(readFile(path.join(root, "calls"))).rejects.toMatchObject({ code: "ENOENT" });
    expect(events.map(e => e.type)).toEqual(["started", "completed"]);
    expect(events.at(-1)).toMatchObject({ exitCode: null, timedOut: false, error: "command aborted" });
  });

  it("运行中取消按实际中止报告，输出可用且不重发命令", async () => {
    const controller = new AbortController();
    const stop = subscribeShellTranscript(event => {
      if (event.type === "output" && event.data.includes("ready")) controller.abort();
    });
    try {
      const tool = createBashTool({ commandShell: { file: process.execPath, args: ["-e"] } });
      const command = 'require("node:fs").appendFileSync("calls","once"); console.log("ready"); setInterval(() => {}, 1000)';
      const result = await tool.execute({ command, timeoutMs: 10_000 }, context(controller.signal));
      expect(result.isError).toBe(true);
      expect(result.outcome).toBe("aborted");
      expect(result.content).toContain("ready");
      expect(events.at(-1)).toMatchObject({ type: "completed", timedOut: false, error: "command aborted" });
      expect(await readFile(path.join(root, "calls"), "utf8")).toEqual("once");
    } finally { stop(); }
  }, 15_000);

  it.each(["sync", "async"])("解释器启动错误 %s 保留原有失败，不回退到其他解释器", async mode => {
    const file = mode === "sync" ? "invalid\0name" : path.join(root, "missing-shell");
    const tool = createBashTool({ commandShell: { file, args: ["-c"] } });
    const result = await tool.execute({ command: "echo fallback > called" }, context());
    expect(result.isError).toBe(true);
    expect(result.content).toContain("stderr");
    expect(result.content).not.toContain("退出码 0");
    expect(events[0]).toMatchObject({ type: "started" });
    expect(events.filter(e => e.type === "completed")).toHaveLength(1);
    expect(events.at(-1)).toMatchObject({ type: "completed", exitCode: null, error: "command failed" });
    await expect(readFile(path.join(root, "called"))).rejects.toMatchObject({ code: "ENOENT" });
  });
});

// 解释器启动模板与模型说明。命令进程全程打桩，实际执行另有临时工作区用例。
import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";

const spawnCalls = vi.hoisted(() => [] as unknown[][]);

vi.mock("node:child_process", async (importOriginal) => {
  const original = await importOriginal<typeof import("node:child_process")>();
  return {
    ...original,
    spawn: vi.fn((...args: unknown[]) => {
      spawnCalls.push(args);
      const child = new EventEmitter() as unknown as Record<string, unknown>;
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      child.pid = 4321;
      child.kill = vi.fn();
      queueMicrotask(() => (child as unknown as EventEmitter).emit("close", 0));
      return child;
    }),
  };
});

import { createBashTool, runCommand, subscribeShellTranscript, type ShellTranscriptEvent } from "../src";
import { shellSyntax, spawnCommand } from "../src/command-shell";
import { createExecutionScope, type ToolContext } from "@innocenceharness/harness-tools";

const ctx = (): ToolContext => ({
  workspaceRoot: "D:\\work",
  signal: new AbortController().signal,
  log: () => {},
  scope: createExecutionScope("Bash"),
});

describe("runCommand commandShell spawn shape", () => {
  it.runIf(process.platform === "win32").each(["cmd", "cmd.exe", "D:\\shell\\CMD.ExE", "D:/shell/cmd.exe"])(
    "精确 %s 模板按原始命令行传递带引号的值", async file => {
      spawnCalls.length = 0;
      const command = '  "a b.exe" "x & y" "a(b)"  ';
      await runCommand({ command, cwd: "D:\\work", commandShell: { file, args: ["/D", "/s", "/c"] } });
      expect(spawnCalls).toHaveLength(1);
      const [program, args, options] = spawnCalls[0];
      expect(program).toBe(file);
      expect(args).toEqual(["/D", "/s", "/c", '"' + command + '"']);
      expect(options).toMatchObject({
        shell: false, windowsVerbatimArguments: true, windowsHide: true, argv0: file.replaceAll("/", "\\"),
      });
    },
  );

  it("非目标平台即使同名同参数也保留直接参数，并为本次启动创建独立进程组", () => {
    spawnCalls.length = 0;
    const command = 'program "a & b"';
    const template = { file: "/bin/cmd.exe", args: ["/d", "/s", "/c"] };
    spawnCommand(command, "/work", template, "linux");
    const [file, args, options] = spawnCalls[0];
    expect(file).toBe(template.file);
    expect(args).toEqual([...template.args, command]);
    expect(options).toMatchObject({ shell: false, detached: true, cwd: "/work" });
    expect(options).not.toHaveProperty("windowsVerbatimArguments");
    expect(shellSyntax(undefined, "linux")).toContain("sh syntax");
  });

  it.runIf(process.platform === "win32").each([
    { cwd: "\\\\files.invalid\\share", explicit: true },
    { cwd: "//files.invalid/share", explicit: false },
    { cwd: "\\\\?\\UNC\\files.invalid\\share", explicit: false },
    { cwd: "\\\\?\\D:\\unsafe. ", explicit: true },
  ])("拒绝 cmd 不支持的起点，不在其他目录执行 $cwd", async ({ cwd, explicit }) => {
    spawnCalls.length = 0;
    const events: ShellTranscriptEvent[] = [];
    const off = subscribeShellTranscript(event => events.push(event));
    vi.stubEnv("comspec", "cmd.exe");
    try {
      const commandShell = explicit ? { file: "cmd.exe", args: ["/d", "/s", "/c"] } : undefined;
      const result = await createBashTool({ commandShell }).execute({ command: "echo hello" }, {
        ...ctx(), workspaceRoot: cwd,
      });
      expect(spawnCalls).toHaveLength(0);
      expect(result.isError).toBe(true);
      expect(result.content).toContain("不支持");
      expect(events.filter(event => event.type !== "output").map(event => event.type)).toEqual(["started", "completed"]);
      expect(events.at(-1)).toMatchObject({ exitCode: null, timedOut: false, error: "command failed" });
    } finally { off(); vi.unstubAllEnvs(); }
  });

  it("其他显式与默认解释器可接收原工作区，不受 cmd 目录限制", () => {
    spawnCalls.length = 0;
    const cwd = "//files.invalid/share";
    vi.stubEnv("comspec", "other.exe");
    try {
      spawnCommand("echo hello", cwd, { file: "other.exe", args: ["-c"] }, "win32");
      spawnCommand("echo hello", cwd, undefined, "win32");
      spawnCommand("echo hello", cwd, undefined, "linux");
      expect(spawnCalls).toHaveLength(3);
      expect(spawnCalls[0][2]).toMatchObject({ shell: false, cwd });
      expect(spawnCalls[1][1]).toMatchObject({ shell: true, cwd });
      expect(spawnCalls[2][1]).toMatchObject({ shell: true, cwd });
    } finally { vi.unstubAllEnvs(); }
  });

  it.each([
    { file: "mycmd.exe", args: ["/d", "/s", "/c"] },
    { file: "cmd.exe.bat", args: ["/d", "/s", "/c"] },
    { file: "cmd.exe", args: ["/s", "/d", "/c"] },
    { file: "cmd.exe", args: ["/d", "/s", "/v:on", "/c"] },
    { file: "cmd.exe", args: ["/c"] },
    { file: "pwsh", args: ["-Command"] },
  ])("保留其他解释器和自定义参数前缀 $file $args", async template => {
    spawnCalls.length = 0;
    const command = '  program "one & two"  ';
    await runCommand({ command, cwd: "D:\\work", commandShell: template });
    const [file, args, options] = spawnCalls[0];
    expect(file).toBe(template.file);
    expect(args).toEqual([...template.args, command]);
    expect(options).toMatchObject({ shell: false, windowsHide: true });
    expect(options).not.toHaveProperty("windowsVerbatimArguments");
  });

  it("default: single-string spawn with { shell: true }", async () => {
    spawnCalls.length = 0;
    const result = await runCommand({ command: "echo hi", cwd: "D:\\work" });
    expect(result.exitCode).toBe(0);
    expect(spawnCalls).toHaveLength(1);
    const [file, options] = spawnCalls[0] as [string, { shell: boolean; cwd: string; windowsHide: boolean }];
    expect(file).toBe("echo hi");
    expect(options).toMatchObject({ shell: true, cwd: "D:\\work", windowsHide: true });
  });

  it("commandShell: prefix template spawn with { shell: false }", async () => {
    spawnCalls.length = 0;
    await runCommand({
      command: "echo hi",
      cwd: "D:\\work",
      commandShell: { file: "C:\\Git\\bin\\bash.exe", args: ["--login", "-c"] },
    });
    expect(spawnCalls).toHaveLength(1);
    const [file, args, options] = spawnCalls[0] as [string, string[], { shell: boolean; cwd: string; windowsHide: boolean }];
    expect(file).toBe("C:\\Git\\bin\\bash.exe");
    expect(args).toEqual(["--login", "-c", "echo hi"]);
    expect(options).toMatchObject({ shell: false, cwd: "D:\\work", windowsHide: true });
  });

  it("createBashTool carries the factory config into execute", async () => {
    spawnCalls.length = 0;
    const tool = createBashTool({ commandShell: { file: "powershell.exe", args: ["-NoProfile", "-Command"] } });
    const result = await tool.execute({ command: "Get-Location" }, ctx());
    expect(result.isError).toBe(false);
    const [file, args, options] = spawnCalls[0] as [string, string[], { shell: boolean }];
    expect(file).toBe("powershell.exe");
    expect(args).toEqual(["-NoProfile", "-Command", "Get-Location"]);
    expect(options.shell).toBe(false);
  });

  it("zero-config bashTool keeps the default spawn shape", async () => {
    spawnCalls.length = 0;
    const tool = createBashTool();
    await tool.execute({ command: "echo hi" }, ctx());
    const [file, options] = spawnCalls[0] as [string, { shell: boolean }];
    expect(file).toBe("echo hi");
    expect(options.shell).toBe(true);
  });
});

describe("命令语法提示", () => {
  it.each([
    { file: "C:\\private-shell\\CMD.exe", args: ["/d", "/s", "/c"], syntax: /cmd\.exe/i },
    { file: "C:\\private-shell\\bash.exe", args: ["--login", "-c"], syntax: /bash/i },
    { file: "powershell.exe", args: ["-NoProfile", "-Command"], syntax: /powershell/i },
    { file: "pwsh.exe", args: ["-Command"], syntax: /pwsh/i },
    { file: "wsl.exe", args: ["-e", "bash", "-lc"], syntax: /bash/i },
    { file: "/private-shell/zsh", args: ["-c"], syntax: /zsh/i },
    { file: "/private-shell/odd-interpreter", args: ["private-arg"], syntax: /configured/i },
  ])("只提示本轮 $syntax 语法，隐藏解释器安装位置与参数", ({ file, args, syntax }) => {
    const tool = createBashTool({ commandShell: { file, args } });
    expect(tool.description).toMatch(syntax);
    expect(tool.description).toMatch(/earlier|previous/i);
    expect(tool.description).not.toMatch(/private-shell|private-arg|odd-interpreter/i);
    expect(JSON.stringify([tool.description, tool.parameters])).not.toMatch(/[\u4e00-\u9fff]/);
  });
});

import { spawn, type ChildProcess } from "node:child_process";
import { join, resolve } from "node:path";
import spawnPortable from "cross-spawn";
import type { StdioServerOptions } from "./jsonrpc";
import { ConnectionFailure } from "./connectionFailure";

type ParseLaunch = (command: string, args: string[], options: {
  env: NodeJS.ProcessEnv; cwd: string;
}) => { file?: string; command: string; args: string[]; options: { windowsVerbatimArguments?: boolean } };

// 继续使用已安装的命令解析器处理脚本垫片、解释器和可执行文件查找。
const parse = (spawnPortable as typeof spawnPortable & { _parse: ParseLaunch })._parse;

function quote(arg: string) {
  if (arg && !/[ \t"]/.test(arg)) return arg;
  return '"' + arg.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, "$1$1") + '"';
}

function launchData(options: StdioServerOptions) {
  const env = { ...process.env, ...options.env };
  const cwd = resolve(options.cwd ?? process.cwd());
  const args = options.args ?? [];
  if ([options.command, cwd, ...args, ...Object.keys(env), ...Object.values(env)]
    .some(value => typeof value !== "string" || value.includes("\0"))) throw new ConnectionFailure("invalid");
  const parsed = parse(options.command, args, { env, cwd });
  if (!parsed.file) throw new ConnectionFailure("invalid");
  const verbatim = parsed.options.windowsVerbatimArguments;
  const file = verbatim ? parsed.command : parsed.command === options.command
    ? parsed.file : parse(parsed.command, [], { env, cwd }).file;
  if (!file) throw new ConnectionFailure("invalid");
  const seen = new Set<string>();
  const pairs = [];
  for (const key of Object.keys(env).sort()) {
    const normalized = key.toUpperCase();
    if (seen.has(normalized)) continue;
    seen.add(normalized);
    pairs.push([key, env[key]]);
  }
  const payload = { file, cwd, env: pairs, args: (verbatim ? parsed.args : parsed.args.map(quote)).join(" ") };
  return Buffer.from(JSON.stringify(payload), "utf8").toString("base64") + "\n";
}

interface JobEvents {
  current?(): Promise<boolean>;
  active(): boolean;
  ready(pid: number): void;
  failed(): void;
}

/** 作业持有者只执行固定脚本。服务的目录、环境、参数从启动管道读取，不进入脚本或其命令行。 */
export function spawnInJob(options: StdioServerOptions, events: JobEvents): ChildProcess {
  const data = launchData(options);
  const system = join(process.env.SystemRoot ?? "C:\\Windows", "System32");
  const proc = spawn(join(system, "WindowsPowerShell", "v1.0", "powershell.exe"),
    ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", script],
    { cwd: system, windowsHide: true, stdio: "pipe" });
  let buffer = "";
  let phase: "preparing" | "checking" | "sent" = "preparing";
  const handoff = async () => {
    // 准备作业期间原订阅可能已失效。核实返回后同步检查撤销，直到写入不再让出执行权。
    const valid = !events.current || await events.current() === true;
    if (!events.active()) return;
    if (!valid || proc.stdin.destroyed || proc.stdin.writableEnded) return events.failed();
    phase = "sent";
    proc.stdin.write(data, error => { if (error) events.failed(); });
  };
  const control = (message: Buffer) => {
    if (!events.active()) return;
    buffer += message.toString("ascii");
    if (buffer.length > 64) return events.failed();
    if (!buffer.endsWith("\n")) return;
    const line = buffer.trim();
    buffer = "";
    if (phase === "preparing" && line === "prepared") {
      phase = "checking";
      void handoff().catch(() => { if (events.active()) events.failed(); });
      return;
    }
    proc.stderr.off("data", control);
    const started = /^started (\d+)$/.exec(line);
    if (phase === "sent" && started) events.ready(Number(started[1]));
    else events.failed();
  };
  proc.stderr.on("data", control);
  return proc;
}

// 先把持有者自身加入独占匿名作业，再启动服务。作业句柄不继承，持有者退出时由系统
// 收回整个作业，不依赖父进程仍存在或进程号没有复用。服务直接继承原始标准输入输出。
const script = String.raw`
$ErrorActionPreference = 'Stop'
try {
Add-Type @'
using System;
using System.Diagnostics;
using System.Runtime.InteropServices;
public static class ProcessGroup {
  [StructLayout(LayoutKind.Sequential)]
  struct Limits {
    public long ProcessTime, JobTime;
    public uint Flags;
    public UIntPtr Min, Max;
    public uint Active;
    public UIntPtr Affinity;
    public uint Priority, Schedule;
    public ulong R, W, O, ReadBytes, WriteBytes, OtherBytes;
    public UIntPtr ProcessMemory, JobMemory, PeakProcessMemory, PeakJobMemory;
  }
  [DllImport("kernel32.dll")]
  static extern IntPtr CreateJobObject(IntPtr attributes, string name);
  [DllImport("kernel32.dll")]
  static extern bool SetInformationJobObject(IntPtr job, int type, ref Limits info, int length);
  [DllImport("kernel32.dll")]
  static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
  [DllImport("kernel32.dll")]
  static extern IntPtr GetStdHandle(int standard);
  [DllImport("kernel32.dll")]
  static extern bool SetHandleInformation(IntPtr handle, int mask, int value);
  public static void Enter() {
    if (!SetHandleInformation(GetStdHandle(-10), 1, 1) || !SetHandleInformation(GetStdHandle(-11), 1, 1))
      throw new InvalidOperationException();
    IntPtr job = CreateJobObject(IntPtr.Zero, null);
    const uint KillOnJobClose = 0x2000;
    Limits limits = new Limits { Flags = KillOnJobClose };
    if (job == IntPtr.Zero || !SetInformationJobObject(job, 9, ref limits, Marshal.SizeOf(limits))
        || !AssignProcessToJobObject(job, Process.GetCurrentProcess().Handle))
      throw new InvalidOperationException();
  }
}
'@
[ProcessGroup]::Enter()
[Console]::Error.WriteLine("prepared")
$json = [System.Text.Encoding]::UTF8.GetString([Convert]::FromBase64String([Console]::ReadLine()))
$spec = ConvertFrom-Json -InputObject $json
$start = New-Object System.Diagnostics.ProcessStartInfo
$start.UseShellExecute = $false
$start.CreateNoWindow = $true
$start.FileName = $spec.file
$start.Arguments = $spec.args
$start.WorkingDirectory = $spec.cwd
$start.EnvironmentVariables.Clear()
foreach ($entry in $spec.env) { $start.EnvironmentVariables[$entry[0]] = $entry[1] }
$start.RedirectStandardError = $true
$child = [System.Diagnostics.Process]::Start($start)
[Console]::Error.WriteLine("started " + $child.Id)
$drain = $child.StandardError.BaseStream.CopyToAsync([System.IO.Stream]::Null)
$child.WaitForExit()
exit 0
} catch { exit 127 }
`;

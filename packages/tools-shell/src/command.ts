import { spawn, type ChildProcess } from "node:child_process";
import { addAbortListener } from "node:events";
import { commandWorkingDirectory } from "@innocenceharness/harness-permissions";
import { spawnCommand, type CommandShell } from "./command-shell";
import { createOutputDecoder, windowsAnsiEncoding } from "./output-decoder";

export const DEFAULT_TIMEOUT_MS = 120_000;
const MAX_OUTPUT_CHARS = 30_000;
// 父进程已结束时，继承输出管道的后代可能使 close 无法到达。
const STOP_GRACE_MS = 1_500;

type Stream = "stdout" | "stderr";
export interface RunCommandOptions {
  command: string;
  cwd: string;
  timeoutMs?: number;
  signal?: AbortSignal;
  maxOutputChars?: number;
  onOutput?: (stream: Stream, data: string) => void;
  /** 宿主解析的非交互命令模板。缺省时使用平台默认解释器。 */
  commandShell?: CommandShell;
}

export interface RunCommandResult {
  stdout: string;
  stderr: string;
  exitCode: number | null;
  timedOut: boolean;
  aborted?: boolean;
}

/** 探测按进程共享。取消单个命令只解除它的等待。 */
async function consoleEncoding(signal?: AbortSignal) {
  if (!signal) return windowsAnsiEncoding();
  let subscription: ReturnType<typeof addAbortListener> | undefined;
  const cancelled = new Promise<null>(resolve => {
    subscription = addAbortListener(signal, () => resolve(null));
  });
  try { return await Promise.race([windowsAnsiEncoding(), cancelled]); }
  finally { subscription?.[Symbol.dispose](); }
}

function killTree(child: ChildProcess, finished: () => boolean) {
  const pid = child.pid;
  const alive = () => !finished() && child.exitCode == null && child.signalCode == null;
  if (!pid || pid <= 0 || finished()) return;
  let attempted = false;
  function direct() {
    if (attempted || !alive()) return;
    attempted = true;
    try { child.kill("SIGKILL"); } catch { /* 进程可能已退出。 */ }
  }
  if (process.platform !== "win32") {
    // 独立组的启动者可能已退出，继承管道的同组后代仍需收尾。
    try { process.kill(-pid, "SIGKILL"); } catch { direct(); }
    return;
  }
  if (!alive()) return;
  try {
    const helper = spawn("taskkill", ["/pid", String(pid), "/T", "/F"], {
      stdio: "ignore", windowsHide: true, timeout: 1_000,
    });
    helper.once("error", direct);
    helper.once("close", code => {
      helper.off("error", direct);
      if (code !== 0) direct();
    });
    helper.unref?.();
  } catch { direct(); }
}

function captureOutput(options: RunCommandOptions) {
  const max = options.maxOutputChars ?? MAX_OUTPUT_CHARS;
  const output = { stdout: "", stderr: "" };
  function write(kind: Stream, chunk: string) {
    const room = max - output.stdout.length - output.stderr.length;
    if (!chunk || room <= 0) return;
    const marker = "…[已截断]";
    const text = chunk.length <= room ? chunk : room > marker.length
      ? chunk.slice(0, room - marker.length) + marker : chunk.slice(0, room);
    output[kind] += text;
    try { options.onOutput?.(kind, text); } catch { /* 实时观察失败不能影响命令结果。 */ }
  }
  function fail(error: unknown) {
    write("stderr", "spawn 失败：" + (error instanceof Error ? error.message : String(error)));
  }
  return { output, write, fail };
}

export async function runCommand(options: RunCommandOptions): Promise<RunCommandResult> {
  const { command, cwd, timeoutMs = DEFAULT_TIMEOUT_MS, signal, commandShell } = options;
  const { output, write, fail } = captureOutput(options);
  const cancelled = () => ({ ...output, exitCode: null, timedOut: false, aborted: true });
  if (signal?.aborted) return cancelled();

  let child: ChildProcess;
  let decoders: Record<Stream, ReturnType<typeof createOutputDecoder>>;
  try {
    const encoding = await consoleEncoding(signal);
    if (signal?.aborted) return cancelled();
    decoders = { stdout: createOutputDecoder(encoding), stderr: createOutputDecoder(encoding) };
    const directory = commandWorkingDirectory(cwd);
    if (signal?.aborted) return cancelled();
    child = spawnCommand(command, directory, commandShell);
  } catch (error) {
    if (signal?.aborted) return cancelled();
    fail(error);
    return { ...output, exitCode: null, timedOut: false };
  }

  return new Promise(resolve => {
    let settled = false;
    let stop: "timeout" | "abort" | undefined;
    let grace: ReturnType<typeof setTimeout> | undefined;
    let subscription: ReturnType<typeof addAbortListener> | undefined;
    const stdout = (data: Buffer) => write("stdout", decoders.stdout.push(data));
    const stderr = (data: Buffer) => write("stderr", decoders.stderr.push(data));
    const onError = (error: Error) => {
      finish(null, error);
      releaseHandles();
    };
    const onClose = (code: number | null) => finish(code);
    const timer = setTimeout(() => interrupt("timeout"), timeoutMs);

    function releaseHandles() {
      child.stdin?.destroy?.();
      child.stdout?.destroy?.();
      child.stderr?.destroy?.();
      child.unref?.();
    }

    function finish(exitCode: number | null, error?: Error) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(grace);
      subscription?.[Symbol.dispose]();
      child.off("close", onClose);
      child.off("error", onError);
      child.stdout?.off("data", stdout);
      child.stderr?.off("data", stderr);
      write("stdout", decoders.stdout.end());
      write("stderr", decoders.stderr.end());
      if (error) fail(error);
      resolve({ ...output, exitCode, timedOut: stop === "timeout", ...(stop === "abort" && { aborted: true }) });
    }

    function interrupt(reason: "timeout" | "abort") {
      if (settled || stop) return;
      stop = reason;
      clearTimeout(timer);
      subscription?.[Symbol.dispose]();
      subscription = undefined;
      grace = setTimeout(() => {
        finish(null);
        releaseHandles();
      }, STOP_GRACE_MS);
      killTree(child, () => settled);
    }

    child.once("error", onError);
    child.once("close", onClose);
    child.stdout?.on("data", stdout);
    child.stderr?.on("data", stderr);
    // 启动函数内部也可能已收到中止。不得错过信号，或让迟到的超时变更首因。
    if (signal?.aborted) interrupt("abort");
    else if (signal) subscription = addAbortListener(signal, () => interrupt("abort"));
  });
}

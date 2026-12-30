import type { ChildProcess } from "node:child_process";
import spawnPortable from "cross-spawn";
import type { TransportEvents } from "./connections";
import { ConnectionFailure, failureKind } from "./connectionFailure";
import { FramedClient } from "./framedClient";
import { spawnInJob } from "./stdioWindowsJob";

export interface StdioServerOptions {
  timeout?: number;
  protocolVersion?: string;
  command: string;
  args?: string[];
  env?: Record<string, string>;
  cwd?: string;
}

export interface RequestOptions { signal?: AbortSignal }

const MAX_LINE = 16 * 1024 * 1024;
const DISPOSE_GRACE_MS = 2_000;
const FORCE_KILL_WAIT_MS = 5_000;

function killGroup(proc: ChildProcess) {
  if (!proc.pid || process.platform === "win32") return;
  // 仅在进程退出事件内尝试回收其独立进程组。若组长号已被复用，不能再按旧号操作。
  if (proc.exitCode !== null || proc.signalCode !== null) {
    try { process.kill(proc.pid, 0); return; }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") return; }
  }
  try { return process.kill(-proc.pid, "SIGKILL"); } catch { /* 组内进程均已退出。 */ }
}

export class StdioJsonRpcClient extends FramedClient {
  private proc?: ChildProcess;
  private readonly current?: TransportEvents["current"];
  private serverPid?: number;
  private buffer = "";
  private closed = false;
  private killed = false;

  constructor(private readonly options: StdioServerOptions, events?: TransportEvents) {
    super(events, options.timeout);
    this.current = events?.current?.bind(events);
  }

  get pid(): number | undefined { return this.serverPid; }

  protected connect(ready: () => void) {
    if (!this.options.command?.trim()) throw new ConnectionFailure("invalid");
    const started = (pid: number) => { this.serverPid = pid; ready(); };
    const proc = this.proc = process.platform === "win32"
      ? spawnInJob(this.options, {
        current: this.current,
        active: () => !this.isExited && !this.killed && !this.closed,
        ready: started,
        failed: () => { this.disconnect("invalid"); this.terminate(); },
      })
      : spawnPortable(this.options.command, this.options.args ?? [], {
        stdio: ["pipe", "pipe", "pipe"], cwd: this.options.cwd, env: { ...process.env, ...this.options.env },
        shell: false, detached: true,
      });
    if (process.platform !== "win32") proc.once("spawn", () => started(proc.pid!));
    proc.stdout?.setEncoding("utf8").on("data", (chunk: string) => this.read(chunk));
    // 错误输出只排空，不缓存，不拼入异常或状态事件。
    proc.stderr?.resume();
    proc.stderr?.on("error", () => {});
    proc.stdin?.on("error", () => this.disconnect(this.serverPid ? "disconnected" : "invalid"));
    proc.stdout?.on("error", () => this.disconnect());
    proc.on("error", error => this.disconnect(failureKind(error)));
    proc.once("exit", () => {
      if (!this.killed) killGroup(proc);
      this.disconnect(this.serverPid ? "disconnected" : "invalid");
    });
    proc.once("close", () => {
      this.closed = true;
      this.buffer = "";
      this.disconnect();
    });
  }

  protected write(text: string) {
    const stream = this.proc?.stdin;
    if (!stream || stream.destroyed || stream.writableEnded) throw new ConnectionFailure("disconnected");
    stream.write(text + "\n", error => { if (error) this.disconnect(); });
  }

  private read(chunk: string) {
    if (this.isExited) return;
    this.buffer += chunk;
    let i: number;
    while ((i = this.buffer.indexOf("\n")) >= 0) {
      if (i > MAX_LINE) break;
      const line = this.buffer.slice(0, i).trim();
      this.buffer = this.buffer.slice(i + 1);
      if (!line) continue;
      this.receive(line);
    }
    if (this.buffer.length > MAX_LINE) {
      this.buffer = "";
      this.disconnect("protocol");
      this.terminate();
    }
  }

  protected async release() {
    const proc = this.proc;
    if (!proc || this.closed) return;
    if (!this.serverPid) this.terminate();
    try { proc.stdin?.end(); } catch { /* 继续回收。 */ }
    if (!this.killed) await this.waitForClose(proc, DISPOSE_GRACE_MS);
    if (!this.closed) {
      this.terminate();
      await this.waitForClose(proc, FORCE_KILL_WAIT_MS);
    }
    proc.stdout?.destroy();
    proc.stderr?.destroy();
    proc.stdin?.destroy();
  }

  private waitForClose(proc: ChildProcess, ms: number) {
    return new Promise<void>(resolve => {
      if (this.closed) return resolve();
      const done = () => { clearTimeout(timer); proc.off("close", done); resolve(); };
      const timer = setTimeout(done, ms);
      proc.once("close", done);
    });
  }

  protected terminate() {
    if (this.killed || !this.proc || this.closed) return;
    this.killed = true;
    if (this.proc.exitCode !== null || this.proc.signalCode !== null) return;
    if (killGroup(this.proc)) return;
    try { this.proc.kill("SIGKILL"); } catch { /* 已退出。 */ }
  }
}

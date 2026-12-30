import { EventEmitter, getEventListeners } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createExecutionScope, type ToolContext } from "@innocenceharness/harness-tools";
import { createBashTool, runCommand, subscribeShellTranscript, type ShellTranscriptEvent } from "../src";

const launch = vi.hoisted(() => vi.fn());
const probe = vi.hoisted(() => vi.fn<() => Promise<string | null>>());
vi.mock("node:child_process", async original => ({
  ...await original<typeof import("node:child_process")>(), spawn: launch,
}));
vi.mock("../src/output-decoder", async original => ({
  ...await original<typeof import("../src/output-decoder")>(), windowsAnsiEncoding: probe,
}));

function fakeChild(pid: number) {
  const stream = () => Object.assign(new EventEmitter(), { destroy: vi.fn() });
  return Object.assign(new EventEmitter(), {
    pid, stdout: stream(), stderr: stream(), stdin: stream(),
    exitCode: null as number | null, signalCode: null, kill: vi.fn(() => true), unref: vi.fn(),
  });
}

const options = { command: "sample", cwd: ".", timeoutMs: 100 };
let controller: AbortController;
let child: ReturnType<typeof fakeChild>;
let helper: ReturnType<typeof fakeChild>;
const context = (): ToolContext => ({
  workspaceRoot: ".", signal: controller.signal, scope: createExecutionScope("Bash"), log: () => {},
});

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  vi.spyOn(process, "kill").mockReturnValue(true);
  child = fakeChild(87001);
  helper = fakeChild(87002);
  launch.mockReset().mockReturnValueOnce(child).mockReturnValue(helper);
  probe.mockReset().mockResolvedValue(null);
  controller = new AbortController();
});

afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); });

function clean() {
  expect(vi.getTimerCount()).toBe(0);
  expect(getEventListeners(controller.signal, "abort")).toHaveLength(0);
  expect(child.stdout.listenerCount("data")).toBe(0);
  expect(child.stderr.listenerCount("data")).toBe(0);
  expect(child.listenerCount("error")).toBe(0);
  expect(child.listenerCount("close")).toBe(0);
}

describe("命令生命周期", () => {
  it("预先中止不探测也不启动", async () => {
    controller.abort();
    const work = runCommand({ ...options, signal: controller.signal });
    await vi.advanceTimersByTimeAsync(0);
    child.emit("close", 0);
    expect(await work).toMatchObject({ aborted: true, timedOut: false, exitCode: null });
    expect(probe).not.toHaveBeenCalled();
    expect(launch).not.toHaveBeenCalled();
    clean();
  });

  it("等待共享代码页探测时中止立即结束，迟到的探测不启动命令", async () => {
    let resolve!: (encoding: string | null) => void;
    probe.mockReturnValueOnce(new Promise(done => { resolve = done; }));
    const finished = vi.fn();
    const work = runCommand({ ...options, signal: controller.signal }).then(finished);
    expect(probe).toHaveBeenCalledTimes(1);
    controller.abort();
    await vi.advanceTimersByTimeAsync(0);
    expect(finished).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ aborted: true, exitCode: null }));
    resolve(null);
    await work;
    await vi.advanceTimersByTimeAsync(0);
    expect(launch).not.toHaveBeenCalled();
    clean();
  });

  it("探测失败时不启动，保留原错误且转录成对", async () => {
    const events: ShellTranscriptEvent[] = [];
    const off = subscribeShellTranscript(event => events.push(event));
    probe.mockRejectedValueOnce(new Error("probe failed"));
    try {
      const result = await createBashTool().execute(options, context());
      expect(result.isError).toBe(true);
      expect(result.content).toContain("probe failed");
      expect(launch).not.toHaveBeenCalled();
      expect(events.map(event => event.type)).toEqual(["started", "output", "completed"]);
      clean();
    } finally { off(); }
  });

  it.each(["timeout", "abort"])("%s 先到时只请求一次终止，不被另一原因覆盖", async first => {
    const work = runCommand({ ...options, signal: controller.signal });
    await vi.advanceTimersByTimeAsync(first === "timeout" ? 100 : 1);
    controller.abort();
    await vi.advanceTimersByTimeAsync(110);
    child.emit("close", null);
    const result = await work;
    expect(result.timedOut).toBe(first === "timeout");
    if (first === "abort") expect(result).toMatchObject({ aborted: true });
    if (process.platform === "win32") {
      expect(launch).toHaveBeenCalledTimes(2);
      expect(launch.mock.calls[1][1]).toEqual(["/pid", String(child.pid), "/T", "/F"]);
    } else {
      expect(process.kill).toHaveBeenCalledExactlyOnceWith(-child.pid, "SIGKILL");
      expect(launch.mock.calls[0][1]).toMatchObject({ detached: true });
    }
    clean();
  });

  it.each(["timeout", "aborted", "success"])("工具回执沿用已确认的 %s，迟到取消不能改判", async expected => {
    const work = createBashTool().execute(options, context());
    await vi.advanceTimersByTimeAsync(expected === "timeout" ? 100 : 1);
    if (expected === "success") child.emit("close", 0);
    controller.abort();
    if (expected !== "success") child.emit("close", null);
    const result = await work;
    expect(result.isError).toBe(expected !== "success");
    expect(result.outcome).toBe(expected === "success" ? undefined : expected);
    clean();
  });

  it("启动调用内同步触发的中止也会终止本次进程", async () => {
    launch.mockReset().mockImplementationOnce(() => { controller.abort(); return child; }).mockReturnValue(helper);
    const work = runCommand({ ...options, signal: controller.signal });
    await vi.advanceTimersByTimeAsync(1);
    child.emit("close", 0);
    expect(await work).toMatchObject({ aborted: true, timedOut: false });
    clean();
  });

  it("错误先于关闭时只冲刷一次两路尾部，完成后不再投递数据", async () => {
    const events: ShellTranscriptEvent[] = [];
    const off = subscribeShellTranscript(event => events.push(event));
    try {
      const work = createBashTool().execute(options, context());
      await vi.advanceTimersByTimeAsync(0);
      child.stdout.emit("data", Buffer.from([0xe4, 0xb8]));
      child.stderr.emit("data", Buffer.from([0xe6]));
      child.emit("error", new Error("start error"));
      const result = await work;
      child.emit("close", 0);
      child.stdout.emit("data", Buffer.from("late"));
      expect(result.isError).toBe(true);
      expect(result.content).toContain("start error");
      expect(result.content.match(/�/g)).toHaveLength(2);
      expect(events[0].type).toBe("started");
      expect(events.at(-1)).toMatchObject({ type: "completed", exitCode: null });
      expect(events.filter(event => event.type === "completed")).toHaveLength(1);
      const output = events.filter(event => event.type === "output").map(event => event.data);
      expect(output).not.toContain("");
      expect(output.join("")).not.toContain("late");
      expect(child.stdout.destroy).toHaveBeenCalledTimes(1);
      expect(child.stderr.destroy).toHaveBeenCalledTimes(1);
      clean();
    } finally { off(); }
  });

  it("继承管道不关闭时超时仍能释放输出并终结一次", async () => {
    const out = vi.fn(), done = vi.fn();
    const work = runCommand({ ...options, signal: controller.signal, onOutput: out }).then(done);
    await vi.advanceTimersByTimeAsync(1);
    child.stdout.emit("data", Buffer.from([0xe4, 0xb8]));
    await vi.runAllTimersAsync();
    expect(done).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ timedOut: true, stdout: "�" }));
    expect(child.stdout.destroy).toHaveBeenCalledTimes(1);
    expect(child.stderr.destroy).toHaveBeenCalledTimes(1);
    expect(child.stdin.destroy).toHaveBeenCalledTimes(1);
    expect(child.unref).toHaveBeenCalledTimes(1);
    child.emit("close", 0);
    child.stdout.emit("data", Buffer.from("late"));
    await work;
    expect(done).toHaveBeenCalledTimes(1);
    expect(out).toHaveBeenCalledExactlyOnceWith("stdout", "�");
    clean();
  });

  it.each(["abort", "timeout"])("独立进程组父进程已退出但仍有管道，%s 终止整组而不重用单个编号", async reason => {
    const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
    Object.defineProperty(process, "platform", { ...platform, value: "linux" });
    try {
      const work = runCommand({ ...options, signal: controller.signal });
      await vi.advanceTimersByTimeAsync(1);
      child.exitCode = 0;
      child.emit("exit", 0);
      if (reason === "abort") controller.abort();
      else await vi.advanceTimersByTimeAsync(100);
      child.emit("close", 0);
      expect((await work).timedOut).toBe(reason === "timeout");
      expect(launch.mock.calls[0][1]).toMatchObject({ detached: true });
      expect(process.kill).toHaveBeenCalledExactlyOnceWith(-child.pid, "SIGKILL");
      expect(child.kill).not.toHaveBeenCalled();
      clean();
    } finally { Object.defineProperty(process, "platform", platform); }
  });

  it.runIf(process.platform === "win32")("父进程已退出时不按可能复用的编号发起树终止", async () => {
    const work = runCommand({ ...options, signal: controller.signal });
    await vi.advanceTimersByTimeAsync(1);
    child.exitCode = 0;
    child.emit("exit", 0);
    controller.abort();
    child.emit("close", 0);
    expect(await work).toMatchObject({ aborted: true, timedOut: false });
    expect(launch).toHaveBeenCalledTimes(1);
    expect(child.kill).not.toHaveBeenCalled();
    clean();
  });

  it.runIf(process.platform === "win32")("辅助进程的迟到错误不再次终止已结算的命令", async () => {
    const work = runCommand({ ...options, signal: controller.signal });
    await vi.advanceTimersByTimeAsync(100);
    child.emit("close", 1);
    await work;
    helper.emit("error", new Error("already exited"));
    helper.emit("close", 1);
    expect(helper.unref).toHaveBeenCalledTimes(1);
    expect(helper.listenerCount("close")).toBe(0);
    expect(helper.listenerCount("error")).toBe(0);
    expect(child.kill).not.toHaveBeenCalled();
    clean();
  });

  it.runIf(process.platform === "win32").each(["throw", "error", "nonzero"])(
    "树终止辅助进程 %s 失败，直接终止只回退一次", async mode => {
      if (mode === "throw") launch.mockImplementationOnce(() => { throw new Error("helper unavailable"); });
      const work = runCommand({ ...options, signal: controller.signal });
      await vi.advanceTimersByTimeAsync(1);
      controller.abort();
      if (mode === "error") helper.emit("error", new Error("helper unavailable"));
      if (mode !== "throw") helper.emit("close", 1);
      child.emit("close", 1);
      expect(await work).toMatchObject({ aborted: true });
      expect(child.kill).toHaveBeenCalledExactlyOnceWith("SIGKILL");
      clean();
    },
  );

  it("转录观察者异常不改变执行结果，不吞掉后续观察者的成对事件", async () => {
    const events: ShellTranscriptEvent[] = [];
    const offBad = subscribeShellTranscript(() => { throw new Error("offline"); });
    const off = subscribeShellTranscript(event => events.push(event));
    try {
      const work = createBashTool().execute(options, context());
      await vi.advanceTimersByTimeAsync(0);
      child.stdout.emit("data", Buffer.from("reply"));
      child.emit("close", 0);
      expect(await work).toMatchObject({ content: "reply", isError: false });
      expect(events.map(event => event.type)).toEqual(["started", "output", "completed"]);
      clean();
    } finally { offBad(); off(); }
  });
});

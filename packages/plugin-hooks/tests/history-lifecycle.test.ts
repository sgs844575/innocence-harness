import type { PermissionsService } from "@innocenceharness/harness-permissions";
import type { MessageProcessorContext } from "@innocenceharness/harness-session";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createHookRunner, createHooksWiring, type HookDefinition, type HookRunOutcome,
  type HookRunFeedback, type HookRunResult, type HooksWiringOptions,
} from "../src";

const permission = { engine: { resolve: async () => ({ decision: "allow" }) } } as unknown as PermissionsService;
const hook = { event: "turnEnd", command: "sweep" } as const;
const flush = () => new Promise<void>(resolve => setImmediate(resolve));
const start = { type: "done", turns: 1 } as const;
function fixture(hooks: HookDefinition[], override: Partial<HooksWiringOptions>) {
  const entries: Array<{ starts: number; results: HookRunOutcome[]; receipts: HookRunFeedback[] }> = [];
  const wiring = createHooksWiring({
    getHooksConfig: async () => hooks, getWorkspaceRoot: () => process.cwd(), getPermissions: () => permission,
    observer: { open() {
      const entry: typeof entries[number] = { starts: 0, results: [], receipts: [] };
      entries.push(entry);
      return {
        started() { entry.starts++; },
        finish(result) { entry.results.push(result); },
        feedback(value) { entry.receipts.push(value); },
      };
    } },
    ...override,
  });
  const input = (ack?: MessageProcessorContext["onInputAppended"]) => wiring.processor.process({
    role: "user", parts: [{ type: "text", text: "Proceed." }],
  }, { scope: { sessionId: "owner" }, provider: {} as never, signal: new AbortController().signal, onInputAppended: ack });
  return { entries, wiring, input };
}
afterEach(() => vi.useRealTimers());

describe("异步反馈的归属与退出边界", () => {
  it("回合结束批次中途下一轮已经开始，尚未入队的记录不能标记等待，后续按相应片段各自确认", async () => {
    let complete!: (result: HookRunResult) => void;
    const runner = vi.fn<() => Promise<HookRunResult>>()
      .mockResolvedValueOnce({ ok: true, output: "First summary." })
      .mockImplementationOnce(() => new Promise(done => { complete = done; }));
    const { entries, wiring, input } = fixture([hook, hook], { runner: { runHook: runner } });
    await input();
    wiring.handleHarnessEvent(start, "owner");
    await flush();
    expect(entries[0].receipts).toEqual([]);
    expect(entries[1].results).toEqual([]);
    const added = vi.fn<NonNullable<MessageProcessorContext["onInputAppended"]>>();
    expect((await input(added)).parts).toHaveLength(1);
    expect(added).not.toHaveBeenCalled();
    complete({ ok: false, exitCode: 4, output: "Check failed." });
    await flush();
    expect(entries.map(e => e.receipts)).toEqual([["pending"], ["pending"]]);
    const message = await input(added);
    expect(added.mock.calls[0][0]).toBe(message.parts[1]);
    expect(added.mock.calls[1][0]).toBe(message.parts[2]);
    added.mock.calls[1][1]();
    expect(entries.map(e => e.receipts.at(-1))).toEqual(["unreported", "append"]);
    await wiring.dispose();
    added.mock.calls[0][1]();
    expect(entries[0].receipts.at(-1)).toBe("unreported");
  });

  it("等待缩短不终止正在运行的结束命令，之后未尝试的命令不登记", async () => {
    vi.useFakeTimers();
    const finish = { ...hook, event: "sessionStop", timeoutMs: 1000 } as const;
    const kill = vi.fn();
    const { entries, wiring } = fixture([finish, finish, finish], {
      runner: createHookRunner({ execFile: (_file, _args, _options, callback) => {
        setTimeout(() => callback(null, "Finished.", ""), 900);
        return { pid: 1234, kill };
      } }),
    });
    const release = wiring.dispose();
    await vi.advanceTimersByTimeAsync(1500);
    await release;
    expect(entries).toHaveLength(2);
    expect(entries[0].results[0]).toMatchObject({ status: "ok", feedback: "noFeed" });
    expect(entries[1].starts).toBe(1);
    expect(entries[1].results).toEqual([]);
    await vi.advanceTimersByTimeAsync(300);
    expect(entries[1].results).toEqual([expect.objectContaining({ status: "ok", exitCode: 0, feedback: "noFeed" })]);
    expect(entries).toHaveLength(2);
    expect(kill).not.toHaveBeenCalled();
  });

  it("旧运行端口在释放后迟到不能追加上下文或启动下一条命令", async () => {
    let complete!: (result: HookRunResult) => void;
    const command = { ...hook, event: "sessionStart" } as const;
    const runHook = vi.fn(() => new Promise<HookRunResult>(done => { complete = done; }));
    const { entries, wiring, input } = fixture([command, command], { runner: { runHook } });
    const pending = input();
    await flush();
    await wiring.dispose();
    await flush();
    expect(entries).toHaveLength(1);
    expect(entries[0].results[0]).toMatchObject({ status: "cancelled" });
    complete({ ok: true, output: "Late context." });
    const message = await pending;
    expect(JSON.stringify(message)).not.toContain("Late context.");
    expect(entries[0].results).toHaveLength(1);
    expect(runHook).toHaveBeenCalledOnce();
  });

  it("正在关闭的宿主不启动结束命令或伪造记录", async () => {
    const runHook = vi.fn(async () => ({ ok: true, output: "Unexpected." }));
    const { entries, wiring } = fixture([{ ...hook, event: "sessionStop" }], {
      runner: { runHook }, isHostShuttingDown: () => true,
    });
    await wiring.dispose();
    expect(entries).toEqual([]);
    expect(runHook).not.toHaveBeenCalled();
  });

  it("真实单管道超限反馈为运行故障且正文不能进入记录", async () => {
    const { entries, input } = fixture([{
      event: "sessionStart", command: "check-output",
      commandTokens: [process.execPath, "-e", 'process.stdout.write("canary" + "y".repeat(70000))'],
    }], {});
    await input();
    expect(entries[0].starts).toBe(1);
    expect(entries[0].results[0].status).toBe("failed");
    expect(entries[0].results[0].exitCode).toBeUndefined();
    expect(JSON.stringify(entries)).not.toMatch(/canary|yyyyyy|MAXBUFFER/);
  });

  it("正式进程保留通用状态句，既不暴露转义命令和参数也不丢失合并分行", async () => {
    const { entries, input } = fixture([{
      event: "sessionStart", command: "check-output",
      commandTokens: [process.execPath, "-e", 'process.stdout.write("All checks passed.");process.stderr.write("No warnings.")'],
    }], {});
    await input();
    expect(entries[0].starts).toBe(1);
    expect(entries[0].results[0]).toMatchObject({
      status: "ok", exitCode: 0, output: { hidden: false, truncated: false, text: "All checks passed.\nNo warnings." },
    });
  });
});

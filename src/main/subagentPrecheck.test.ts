import { appendFileSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { IPC, type PermissionPrecheck, type SubagentLifecycleEvent } from "../shared/ipc";
import { createRuntimeHooks, type PendingPermissionRegistry } from "./runtimeHooks";
import { createSession, initSessionStore, sessionSubagentHistoryFile } from "./sessions";
import { appendSubagentHistoryEvent, readSubagentHistory } from "./subagentHistoryStore";

const send = vi.hoisted(() => vi.fn());
vi.mock("./appWindow", () => ({ getMainWindow: () => ({ isDestroyed: () => false, webContents: { send } }) }));
vi.mock("./logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "child-precheck-"));
  initSessionStore(dir);
  send.mockClear();
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function setup() {
  const pending: PendingPermissionRegistry = new Map();
  const hooks = createRuntimeHooks(pending);
  const session = createSession().id;
  const child = (childId: string, parentSessionId = session) => {
    const origin = { kind: "subagent" as const, childId };
    const emit = (event: Partial<SubagentLifecycleEvent>) => hooks.onSubagentLifecycle!({
      childId, parentSessionId, description: "check", status: "running", ...event,
    });
    emit({ status: "started" });
    return {
      emit,
      call: (invocationId: string) => emit({ tool: { name: "Read", phase: "call", invocationId } }),
      result: (invocationId: string) => emit({ tool: { name: "Read", phase: "result", invocationId, result: "done" } }),
      decide: (invocationId: string, precheck: PermissionPrecheck) => hooks.onPermission!(
        parentSessionId, "parent-turn", {
          type: "permission", id: "reused", toolName: "Read", origin, invocationId,
          resolution: { via: precheck.decision === "ask" ? "ask" : "classifier",
            decision: precheck.decision === "allow" ? "allow" : "deny", precheck },
        },
      ),
      ask: (invocationId: string, precheck: PermissionPrecheck) => hooks.askPermission(parentSessionId, "parent-turn", {
        requestId: invocationId, origin,
        call: { invocationId, toolName: "Read", toolCallId: "reused", args: { path: "a" }, origin,
          resource: { kind: "path", action: "read", scope: "a" }, precheck },
      }),
    };
  };
  const results = () => send.mock.calls
    .filter(([channel, event]) => channel === IPC.subagentLifecycle && event.tool?.phase === "result")
    .map(([, event]) => event.tool);
  return { child, pending, results, session, hooks };
}

describe("子代理实时预审回执", () => {
  it("同一子代理重复使用尚未返回的执行编号时不猜测归属", () => {
    const { child, results } = setup();
    const run = child("sub");
    run.call("duplicate");
    run.emit({ textSegment: "interleaved" });
    run.call("duplicate");
    run.decide("duplicate", { decision: "allow", reason: "ambiguous" });
    run.result("duplicate");
    expect(results()[0]).not.toHaveProperty("precheck");
  });

  it("同名并发、重复模型编号和其他会话按实际调用关联，结果只消费一次", () => {
    const { child, results, session, hooks } = setup();
    const a = child("a");
    const b = child("b");
    const other = child("a", createSession().id);
    a.call("one"); a.call("two"); b.call("one"); other.call("one");
    a.decide("one", { decision: "allow", reason: "first", cached: true });
    a.decide("two", { decision: "deny", reason: "second" });
    b.decide("one", { decision: "allow", reason: "other child" });
    other.decide("one", { decision: "ask", fallback: "timeout" });
    hooks.onCompleted(session, "parent-turn", { finishReason: "stop", aborted: false });
    a.result("two"); b.result("one"); other.result("one"); a.result("one"); a.result("one");
    expect(results().map((tool) => tool.precheck)).toEqual([
      { decision: "deny", reason: "second" }, { decision: "allow", reason: "other child" },
      { decision: "ask", fallback: "timeout" }, { decision: "allow", reason: "first", cached: true }, undefined,
    ]);
    const raw = readFileSync(sessionSubagentHistoryFile(session)!, "utf8");
    expect(raw).not.toMatch(/first|second|other child|precheck|permissionSource/);
    expect(raw).toContain('"invocationId":"two"');
  });

  it("只把明确的人工回执附到转人工结果，私有附注不进入子代理档案或回执", async () => {
    const { child, results, pending, session } = setup();
    const run = child("sub");
    const fallback = { decision: "ask", fallback: "undecided", reason: "live-only" } as const;
    const note = "private-note";
    run.call("explicit");
    const answer = run.ask("explicit", fallback);
    pending.get("explicit")!.finish("deny", note, "deniedNote");
    expect(await answer).toEqual({ response: "deny", note });
    run.decide("explicit", fallback);
    run.result("explicit");
    run.call("cancelled");
    const cancelled = run.ask("cancelled", fallback);
    pending.get("cancelled")!.finish("deny");
    await cancelled;
    run.decide("cancelled", fallback);
    run.result("cancelled");
    expect(results()[0]).toMatchObject({ precheck: fallback, permissionSource: "deniedNote" });
    expect(results()[1]).toMatchObject({ precheck: fallback });
    expect(results()[1]).not.toHaveProperty("permissionSource");
    expect(JSON.stringify(results())).not.toContain(note);
    expect(readFileSync(sessionSubagentHistoryFile(session)!, "utf8")).not.toMatch(/live-only|private-note|permissionSource/);
  });

  it.each(["failed", "completed", "cancelled"] as const)("终态 %s 与续跑丢弃未消费和迟到的理由", (status) => {
    const { child, results } = setup();
    const run = child("sub");
    run.call("same");
    run.decide("same", { decision: "allow", reason: "before" });
    run.emit({ status });
    run.decide("same", { decision: "allow", reason: "late" });
    run.emit({ resumed: true });
    run.result("same");
    run.decide("orphan", { decision: "deny", reason: "orphan" });
    run.call("orphan");
    run.result("orphan");
    expect(results().map((tool) => tool.precheck)).toEqual([undefined, undefined]);
  });

  it("档案读写两端都剔除仅限实况的字段，不改变原事件", () => {
    const file = sessionSubagentHistoryFile(createSession().id)!;
    const event: SubagentLifecycleEvent = {
      childId: "child", parentSessionId: "session", status: "running", description: "check",
      tool: { name: "Read", phase: "result", invocationId: "one", permissionSource: "allowOnce",
        precheck: { decision: "ask", fallback: "undecided", reason: "live-only" } },
    };
    appendSubagentHistoryEvent(file, event, 1);
    expect(readFileSync(file, "utf8")).not.toMatch(/live-only|permissionSource|precheck/);
    expect(event.tool?.precheck?.reason).toBe("live-only");
    appendFileSync(file, JSON.stringify({ at: 2, event }) + "\n", "utf8");
    const replay = readSubagentHistory(file);
    expect(replay).toHaveLength(2);
    expect(replay.map(({ event }) => event.tool)).toEqual([
      { name: "Read", phase: "result", invocationId: "one" }, { name: "Read", phase: "result", invocationId: "one" },
    ]);
  });
});

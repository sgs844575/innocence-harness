import { randomUUID } from "node:crypto";
import fs from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { AutomationDefinition, AutomationRun } from "@innocenceharness/harness-automation";
import { createAutomationStore } from "./automationStore";

// 用较小的文档限额复现临界写入，避免在全仓并行测试中反复构造大字符串。
vi.mock("./automationStoreFile", async (original) => ({
  ...await original<typeof import("./automationStoreFile")>(), MAX_AUTOMATION_BYTES: 4096,
}));

const target = { sessionId: "sess_target", sessionCreatedAt: 1, taskId: "", routeId: "main", workspaceId: "a".repeat(64) };
const reserved = (): AutomationRun => ({
  id: "automation_" + randomUUID(), definitionUpdatedAt: 1, target, reservedAt: 2, status: "reserved", trigger: "manual",
});
const job: AutomationDefinition = {
  id: "job", name: "Review", enabled: true, createdAt: 1, updatedAt: 1, runCount: 9,
  candidate: {
    trigger: { kind: "manual", expression: "manual" }, actions: [{ kind: "review", command: "Review changes." }],
    constraints: [], reviewSummary: "Review changes.",
  },
};
const other: AutomationDefinition = {
  ...job, id: "other", history: [{ ...reserved(), status: "running", startedAt: 3 }],
};
function pending(margin: number): AutomationDefinition {
  const entry = { ...job, history: [reserved(), reserved()] };
  const bytes = Buffer.byteLength(JSON.stringify({ version: 2, revision: 9, definitions: [entry, other] }));
  return { ...entry, name: entry.name + "x".repeat(4096 - bytes - margin) };
}

let dir: string;
let file: string;
beforeEach(() => {
  dir = fs.realpathSync(fs.mkdtempSync(path.join(tmpdir(), "automation-boundary-")));
  file = path.join(dir, "automations.json");
  fs.writeFileSync(file, JSON.stringify({ version: 2, revision: 8, definitions: [job, other] }), "utf8");
});
afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(dir, { recursive: true, force: true });
});

it("为所有未决请求及其他定义的运行预留终态容量，过量接收和后续编辑均不改变旧值", () => {
  const store = createAutomationStore(file);
  const before = fs.readFileSync(file, "utf8");
  expect(() => store.save(pending(100))).toThrow();
  expect(fs.readFileSync(file, "utf8")).toBe(before);
  expect(store.list()).toEqual([job, other]);
  const accepted = pending(160);
  store.save(accepted);
  const next = fs.readFileSync(file, "utf8");
  expect(() => store.save({ ...accepted, name: accepted.name + "x".repeat(60), updatedAt: 2 })).toThrow();
  expect(fs.readFileSync(file, "utf8")).toBe(next);
  expect(store.list()).toEqual([accepted, other]);
});

it("计数和修订进位、最长时间戳与重启收尾仍能在已接收的界限内完成", () => {
  vi.spyOn(Date, "now").mockReturnValue(Number.MAX_SAFE_INTEGER);
  const store = createAutomationStore(file);
  const accepted = pending(160);
  store.save(accepted);
  const history = accepted.history!.slice();
  history[0] = { ...history[0]!, status: "running", startedAt: Number.MAX_SAFE_INTEGER - 1 };
  store.save({ ...accepted, runCount: 10, history });
  const reopened = createAutomationStore(file, { recoverInterrupted: true });
  expect(reopened.list()[0]!.history?.map((item) => item.status)).toEqual(["unknown", "interrupted"]);
  expect(reopened.list()[1]!.history![0]!.status).toBe("unknown");
  expect(reopened.list()[0]!.runCount).toBe(10);
  expect(fs.statSync(file).size).toBeLessThanOrEqual(4096);
  expect(JSON.parse(fs.readFileSync(file, "utf8")).revision).toBe(11);
});

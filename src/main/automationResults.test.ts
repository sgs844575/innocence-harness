import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { AutomationDefinition, AutomationRun } from "@innocenceharness/harness-automation";
import type { ChatMessage } from "../shared/ipc";
import type { AutomationReviewSummary } from "./automationResults";
import { automationView, createAutomationResults } from "./automationResults";
import { bindSessionTurn } from "./sessionTurnIdentity";

const state = vi.hoisted(() => ({ messages: [] as ChatMessage[] }));
vi.mock("./sessions", () => ({ requireSessionHistory: () => state }));
const target = { sessionId: "original", sessionCreatedAt: 5, taskId: "", routeId: "main", workspaceId: "a".repeat(64) };
const run: AutomationRun = {
  id: "automation_1", status: "completed", trigger: "schedule", reservedAt: 10, startedAt: 11, endedAt: 20,
  target, definitionUpdatedAt: 6,
};
let definition: AutomationDefinition;
let original: ChatMessage;
const targets = { matches: vi.fn(() => true), resolve: vi.fn(() => target) };
const review = vi.fn<() => Promise<AutomationReviewSummary>>();
const { history, locate } = createAutomationResults({ targets, review, service: () => ({ list: () => [definition] }) });
const lookup = () => locate("job", run.id);

beforeEach(() => {
  definition = {
    id: "job", name: "Review", targetSessionId: "different", createdAt: 6, updatedAt: 21, enabled: true,
    candidate: { trigger: { kind: "manual", expression: "manual" }, constraints: [], reviewSummary: "Review",
      actions: [{ kind: "review", command: "Review." }] },
    history: [run], runCount: 1,
  };
  original = { id: "display-after-restart", createdAt: 20, role: "assistant", parts: [] };
  bindSessionTurn(original, run.id);
  state.messages = [{ ...original, id: run.id }, original];
  review.mockResolvedValue({ fileCount: 0, partial: false });
});
afterEach(() => vi.clearAllMocks());

it("历史倒序且仅暴露摘要，定义改绑后仍按持久轮次回查原会话", async () => {
  const latest = { ...run, id: "automation_2", status: "running" as const, endedAt: undefined };
  definition.history!.push(latest);
  const rows = history("job");
  expect(rows.map((item) => item.id)).toEqual([latest.id, run.id]);
  expect(rows[1]).not.toHaveProperty("target");
  const view = automationView(definition, targets);
  expect(view.latestRun).toEqual(rows[0]);
  expect(view).not.toHaveProperty("history");
  expect(await lookup()).toEqual({ kind: "turn", sessionId: "original", messageId: original.id, turn: 2, fileCount: 0, partial: false, changes: "empty" });
  expect(review).toHaveBeenCalledWith({ sessionId: "original", messageId: original.id });
  expect(await locate("job", latest.id)).toEqual({ kind: "unavailable", reason: "active" });
  expect(await locate("other", run.id)).toEqual({ kind: "unavailable", reason: "missing" });
});

it("未核实不冒充无变化，审查过程中会话变更时不返回陈旧定位", async () => {
  review.mockResolvedValueOnce({ fileCount: 0, partial: true });
  expect(await lookup()).toMatchObject({ changes: "unverified" });
  review.mockRejectedValueOnce(new Error("private"));
  expect(await lookup()).toMatchObject({ changes: "unverified" });
  review.mockImplementationOnce(async () => {
    state.messages = [{ ...original, id: run.id }];
    return { fileCount: 0, partial: false };
  });
  expect(await lookup()).toEqual({ kind: "unavailable", reason: "unverified" });
  expect(await lookup()).toEqual({ kind: "unavailable", reason: "unverified" });
});

it("未启动、目标变化与任务路由不转向普通会话审查", async () => {
  definition.history = [{ ...run, startedAt: undefined, status: "cancelled" }];
  expect(await lookup()).toMatchObject({ reason: "notStarted" });
  definition.history = [{ ...run, target: { ...target, taskId: "work", routeId: "route1" } }];
  targets.matches.mockReturnValueOnce(false);
  expect(await lookup()).toMatchObject({ reason: "target" });
  expect(await lookup()).toEqual({ kind: "task", taskId: "work", routeId: "route1", sessionId: "original" });
  expect(review).not.toHaveBeenCalled();
});

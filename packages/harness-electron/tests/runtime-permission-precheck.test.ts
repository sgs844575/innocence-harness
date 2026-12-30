import { describe, expect, it } from "vitest";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { PermissionPrecheck } from "@innocenceharness/harness-permissions";
import type { Message } from "@innocenceharness/harness-session";
import type { Delta, Provider } from "@innocenceharness/harness-providers";
import { createMockProvider } from "@innocenceharness/provider-mock";
import {
  DEFAULT_SETTINGS,
  HarnessRuntime,
  decodeTranscript,
  staticSpineSuite,
  type AgentSession,
  type HarnessSettings,
  type LiveToolPart,
  type PermissionAsk,
  type PluginFactoryContext,
  type RuntimeHooks,
  type RuntimePermissionEvent,
} from "../src";
import type { HarnessPlugin } from "../src/registry";
import { checkMissingMeterRows } from "./helpers/meterRows";

const SESSION_ID = "session-precheck";
const PRECHECK_REASON = "A reversible file read needs no approval.";
const DENIAL_NOTE = "  Use the approved review path.\nDo not retry this command.  ";

const readRequest = {
  toolName: "Read",
  resource: { action: "read", kind: "path", scope: "guide.md" },
  args: { path: "guide.md" },
} as const;

function readToolPlugin(executed: () => void): HarnessPlugin {
  return {
    name: "precheck-read-probe",
    activate(ctx) {
      ctx.registerTool({
        name: readRequest.toolName,
        description: "Read the deterministic approval fixture",
        readOnly: true,
        sideEffect: "none",
        parameters: { type: "object", properties: { path: { type: "string" } } },
        permissionResource: () => readRequest.resource,
        async execute() {
          executed();
          return { content: "guide contents" };
        },
      });
    },
  };
}

function recordingHooks(answer: "allow" | { response: "deny"; note: string }) {
  const asks: Array<{ sessionId: string; messageId: string; ask: PermissionAsk }> = [];
  const receipts: RuntimePermissionEvent[] = [];
  const tools: Array<{ messageId: string; part: LiveToolPart }> = [];
  const requests: Array<{ messageId: string; messages: Message[] }> = [];
  const errors: string[] = [];
  const hooks: RuntimeHooks = {
    onDelta: () => {},
    onTool: (_sessionId, messageId, part) => tools.push({ messageId, part }),
    onThinking: () => {},
    onCompleted: () => {},
    onError: (_sessionId, _messageId, error) => errors.push(error),
    askPermission: async (sessionId, messageId, ask) => {
      asks.push({ sessionId, messageId, ask });
      return answer;
    },
    onPermission: (_sessionId, _messageId, event) => receipts.push(event),
    log: () => {},
  };
  return { hooks, asks, receipts, tools, requests, errors };
}

function historyTexts(messages: readonly Message[]): string[] {
  return messages.flatMap((message) => message.parts
    .filter((part) => part.type === "text")
    .map((part) => part.text));
}

async function transcriptRows(file: string): Promise<Array<Record<string, unknown>>> {
  const raw = await fs.readFile(file, "utf8");
  return raw.trim().split("\n").filter(Boolean).map((line) => JSON.parse(line) as Record<string, unknown>);
}

describe("G-09a runtime precheck", () => {
  it("attaches a classifier precheck only to its receipt and leaves the persisted request unchanged", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "innocence-precheck-"));
    const persistDir = path.join(root, "transcripts");
    const recorded = recordingHooks("allow");
    const classificationInputs: unknown[] = [];
    const precheck: PermissionPrecheck = {
      decision: "allow",
      reason: PRECHECK_REASON,
      cached: true,
    };
    let executions = 0;
    let runtime: HarnessRuntime | undefined;
    try {
      runtime = new HarnessRuntime({
        settings: () => ({ ...DEFAULT_SETTINGS, workspaceRoot: root, permissionClassifier: true }),
        hooks: recorded.hooks,
        persistDir,
        pluginsForSession: () => [readToolPlugin(() => { executions += 1; })],
        permissionClassifierFor: () => ({
          classify: async () => undefined,
          classifyDetailed: async (input) => {
            classificationInputs.push(input);
            return precheck;
          },
        }),
        providerFactory: () => createMockProvider({
          turns: [
            { toolCalls: [{ toolName: "Read", args: { path: "guide.md" } }] },
            { text: "read complete" },
          ],
        }),
        sessionSpine: staticSpineSuite,
      });

      await runtime.send({
        sessionId: SESSION_ID,
        taskId: "",
        routeId: "main",
        text: "Read guide.md",
        messageId: "message-precheck",
      });

      expect(recorded.errors).toEqual([]);
      expect(recorded.asks).toEqual([]);
      expect(executions).toBe(1);
      expect(classificationInputs).toHaveLength(1);
      expect(classificationInputs[0]).not.toHaveProperty("request.toolCallId");
      expect(classificationInputs[0]).not.toHaveProperty("request.invocationId");
      const invocationId = recorded.tools[0]?.part.invocationId;
      expect(invocationId).toBeTruthy();
      expect(recorded.tools.map(({ part }) => part.invocationId)).toEqual([invocationId, invocationId]);
      expect(recorded.receipts).toEqual([{
        type: "permission",
        id: "call_1",
        invocationId,
        toolName: "Read",
        origin: { kind: "main", routeId: "main" },
        resolution: { via: "classifier", decision: "allow", precheck },
      }]);
      expect(JSON.stringify(recorded.receipts)).toContain(PRECHECK_REASON);

      const allRows = await transcriptRows(path.join(persistDir, `${SESSION_ID}.jsonl`));
      const rows = checkMissingMeterRows(allRows, 2, "tools");
      expect(rows.map((row) => row.type)).toEqual(["turn-v2", "turn-v2", "turn-delta", "turn-delta"]);
      expect(rows.map((row) => row.turnId)).toEqual([
        "message-precheck",
        "message-precheck",
        "message-precheck",
        "message-precheck",
      ]);
      expect(JSON.stringify(allRows)).not.toContain(PRECHECK_REASON);
      const decoded = decodeTranscript((await fs.readFile(
        path.join(persistDir, `${SESSION_ID}.jsonl`),
        "utf8",
      )));
      expect(historyTexts(decoded.history).filter((text) => text === "Read guide.md")).toHaveLength(1);
      expect(JSON.stringify(decoded.history)).toContain("guide contents");
      const saved = decoded.history.flatMap((message) => message.parts)
        .filter((part) => part.type === "toolCall" || part.type === "toolResult");
      expect(saved).toMatchObject([
        { type: "toolCall", id: "call_1", invocationId },
        { type: "toolResult", toolCallId: "call_1", invocationId },
      ]);
    } finally {
      await runtime?.disposeAll();
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it.each(["undecided", "timeout", "error"] as const)(
    "passes an ask precheck to the decider on %s without disclosing a denial note",
    async (fallback) => {
      const root = await fs.mkdtemp(path.join(os.tmpdir(), "innocence-precheck-"));
      const recorded = recordingHooks({ response: "deny", note: DENIAL_NOTE });
      const precheck: PermissionPrecheck = { decision: "ask", fallback };
      let executions = 0;
      let runtime: HarnessRuntime | undefined;
      try {
        runtime = new HarnessRuntime({
          settings: () => ({ ...DEFAULT_SETTINGS, workspaceRoot: root, permissionClassifier: true }),
          hooks: recorded.hooks,
          pluginsForSession: () => [readToolPlugin(() => { executions += 1; })],
          permissionClassifierFor: () => ({
            classify: async () => undefined,
            classifyDetailed: async () => precheck,
          }),
          providerFactory: () => createMockProvider({
            turns: [
              { toolCalls: [{ toolName: "Read", args: { path: "guide.md" } }] },
              { text: "stopped after denial" },
            ],
          }),
          sessionSpine: staticSpineSuite,
        });

        await runtime.send({
          sessionId: SESSION_ID,
          taskId: "",
          routeId: "main",
          text: "Read guide.md",
          messageId: "message-fallback",
        });

        expect(recorded.errors).toEqual([]);
        expect(executions).toBe(0);
        expect(recorded.asks).toHaveLength(1);
        expect(recorded.asks[0]!.messageId).toBe("message-fallback");
        expect(recorded.asks[0]!.ask.call).toMatchObject(readRequest);
        expect(recorded.asks[0]!.ask.call.precheck).toEqual(precheck);
        const invocationId = recorded.asks[0]!.ask.call.invocationId;
        expect(invocationId).toBeTruthy();
        expect(recorded.tools.map(({ part }) => part.invocationId)).toEqual([invocationId, invocationId]);
        expect(recorded.receipts).toEqual([{
          type: "permission",
          id: "call_1",
          invocationId,
          toolName: "Read",
          origin: { kind: "main", routeId: "main" },
          resolution: { via: "ask", decision: "deny", precheck },
        }]);
        expect(JSON.stringify(recorded.asks)).not.toContain(DENIAL_NOTE);
        expect(JSON.stringify(recorded.receipts)).not.toContain(DENIAL_NOTE);
        expect(recorded.tools[1]?.part).toMatchObject({
          type: "toolResult", isError: true, content: expect.stringContaining(DENIAL_NOTE),
        });
      } finally {
        await runtime?.disposeAll();
        await fs.rm(root, { recursive: true, force: true });
      }
    },
  );

  it("applies off/on/on/off on the same session from the next turn, reuses the on session, and adds no transcript row", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "innocence-precheck-"));
    const persistDir = path.join(root, "transcripts");
    const recorded = recordingHooks("allow");
    const classifierFactories: Array<{ build: number; enabled: boolean }> = [];
    const buildSnapshots: boolean[] = [];
    const builtSessions: AgentSession[] = [];
    let providerBuilds = 0;
    let modelTurns = 0;
    let current: HarnessSettings = {
      ...DEFAULT_SETTINGS,
      workspaceRoot: root,
      permissionClassifier: false,
    };
    let runtime: HarnessRuntime | undefined;
    try {
      runtime = new HarnessRuntime({
        settings: () => current,
        hooks: recorded.hooks,
        persistDir,
        pluginsForSession: () => [],
        permissionClassifierFor: (settings) => {
          const build = buildSnapshots.length + 1;
          buildSnapshots.push(settings.permissionClassifier === true);
          if (settings.permissionClassifier !== true) return undefined;
          classifierFactories.push({ build, enabled: settings.permissionClassifier === true });
          return { classify: async () => undefined };
        },
        agentFactory: async (_context: PluginFactoryContext, create) => {
          const session = await create();
          builtSessions.push(session);
          return session;
        },
        providerFactory: () => {
          providerBuilds += 1;
          const provider: Provider = {
            id: "precheck-runtime-probe",
            async *chat(request): AsyncIterable<Delta> {
              const history = request.messages.map((message) => ({
                role: message.role,
                parts: message.parts.map((part) => ({ ...part })),
              })) as Message[];
              recorded.requests.push({
                messageId: history.at(-1)?.parts.find((part) => part.type === "text")?.type === "text"
                  ? String(history.at(-1)!.parts.find((part) => part.type === "text")!.text)
                  : "",
                messages: history,
              });
              const text = ["off one", "on one", "on two", "off two"][modelTurns++]
                ?? "unexpected extra turn";
              yield { type: "text", text };
            },
          };
          return provider;
        },
        sessionSpine: staticSpineSuite,
      });

      const send = (messageId: string, text: string) => runtime!.send({
        sessionId: SESSION_ID,
        taskId: "",
        routeId: "main",
        text,
        messageId,
      });
      await send("message-off-one", "off one prompt");
      current = { ...current, permissionClassifier: true };
      await send("message-on-one", "on one prompt");
      await send("message-on-two", "on two prompt");
      current = { ...current, permissionClassifier: false };
      await send("message-off-two", "off two prompt");

      expect(recorded.errors).toEqual([]);
      expect(buildSnapshots).toEqual([false, true, false]);
      expect(classifierFactories).toEqual([{ build: 2, enabled: true }]);
      expect(providerBuilds).toBe(3);
      expect(modelTurns).toBe(4);
      expect(builtSessions).toHaveLength(3);
      expect(builtSessions[0]).not.toBe(builtSessions[1]);
      expect(builtSessions[1]).not.toBe(builtSessions[2]);
      expect(recorded.asks).toEqual([]);
      expect(recorded.receipts).toEqual([]);
      expect(recorded.requests.map(({ messageId }) => messageId)).toEqual([
        "off one prompt",
        "on one prompt",
        "on two prompt",
        "off two prompt",
      ]);
      expect(historyTexts(recorded.requests[1]!.messages)).toEqual([
        "off one prompt",
        "off one",
        "on one prompt",
      ]);
      expect(historyTexts(recorded.requests[2]!.messages)).toEqual([
        "off one prompt",
        "off one",
        "on one prompt",
        "on one",
        "on two prompt",
      ]);
      expect(historyTexts(recorded.requests[3]!.messages)).toEqual([
        "off one prompt",
        "off one",
        "on one prompt",
        "on one",
        "on two prompt",
        "on two",
        "off two prompt",
      ]);

      const file = path.join(persistDir, `${SESSION_ID}.jsonl`);
      const allRows = await transcriptRows(file);
      const rows = checkMissingMeterRows(allRows, 4);
      expect(rows).toHaveLength(8);
      expect(rows.map((row) => row.type)).toEqual([
        "turn-v2", "turn-v2", "turn-v2", "turn-v2", "turn-v2", "turn-v2", "turn-v2", "turn-v2",
      ]);
      expect(rows.map((row) => row.turnId)).toEqual([
        "message-off-one",
        "message-off-one",
        "message-on-one",
        "message-on-one",
        "message-on-two",
        "message-on-two",
        "message-off-two",
        "message-off-two",
      ]);
      expect(rows.slice(0, -1).every((row) => (
        row.completion === undefined || row.turnId !== rows.at(-1)?.turnId
      ))).toBe(true);
      expect(rows.at(-1)?.completion).toBeDefined();
      expect(JSON.stringify(allRows)).not.toContain("precheck");
      expect(JSON.stringify(allRows)).not.toContain("permissionClassifier");
      const decoded = decodeTranscript(await fs.readFile(file, "utf8"));
      expect(historyTexts(decoded.history)).toEqual([
        "off one prompt",
        "off one",
        "on one prompt",
        "on one",
        "on two prompt",
        "on two",
        "off two prompt",
        "off two",
      ]);
      const serializedResolutions = rows.flatMap((row) => (
        Array.isArray(row.messages) ? row.messages as Message[] : []
      )).flatMap((message) => message.parts)
        .filter((part) => part.type === "toolResult")
        .map((part) => JSON.stringify(part));
      expect(serializedResolutions).toEqual([]);
    } finally {
      await runtime?.disposeAll();
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("does not add a precheck request field when the classifier returns no verdict", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "innocence-precheck-"));
    const recorded = recordingHooks("allow");
    let runtime: HarnessRuntime | undefined;
    try {
      runtime = new HarnessRuntime({
        settings: () => ({ ...DEFAULT_SETTINGS, workspaceRoot: root, permissionClassifier: true }),
        hooks: recorded.hooks,
        pluginsForSession: () => [readToolPlugin(() => {})],
        permissionClassifierFor: () => ({ classify: async () => undefined }),
        providerFactory: () => createMockProvider({
          turns: [
            { toolCalls: [{ toolName: "Read", args: { path: "guide.md" } }] },
            { text: "done" },
          ],
        }),
        sessionSpine: staticSpineSuite,
      });

      await runtime.send({
        sessionId: SESSION_ID,
        taskId: "",
        routeId: "main",
        text: "Read guide.md",
        messageId: "message-legacy-classifier",
      });

      expect(recorded.errors).toEqual([]);
      expect(recorded.asks).toHaveLength(1);
      expect(recorded.asks[0]!.ask.call).not.toHaveProperty("precheck");
      expect(recorded.receipts[0]?.resolution).not.toHaveProperty("precheck");
    } finally {
      await runtime?.disposeAll();
      await fs.rm(root, { recursive: true, force: true });
    }
  });
});

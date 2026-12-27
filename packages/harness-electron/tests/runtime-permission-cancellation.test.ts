import { describe, expect, it } from "vitest";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type {
  PermissionVerdictRequest,
  PermissionVerdictService,
} from "@innocenceharness/harness-ai-runtime";
import type { TurnCompletion } from "@innocenceharness/harness-providers";
import { createMockProvider } from "@innocenceharness/provider-mock";
import {
  createPermissionClassifier,
  DEFAULT_SETTINGS,
  HarnessRuntime,
  staticSpineSuite,
  type PermissionAsk,
  type RuntimeHooks,
  type RuntimePermissionEvent,
} from "../src";
import type { HarnessPlugin } from "../src/registry";

const SESSION_ID = "session-precheck-cancel";

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

function readToolPlugin(executed: () => void): HarnessPlugin {
  return {
    name: "precheck-cancel-read",
    activate(ctx) {
      ctx.registerTool({
        name: "Read",
        description: "Read the deterministic cancellation fixture",
        readOnly: true,
        sideEffect: "none",
        parameters: { type: "object", properties: { path: { type: "string" } } },
        permissionResource: () => ({ action: "read", kind: "path", scope: "guide.md" }),
        async execute() {
          executed();
          return { content: "guide contents" };
        },
      });
    },
  };
}

function harness() {
  const asks: PermissionAsk[] = [];
  const receipts: RuntimePermissionEvent[] = [];
  const completions: TurnCompletion[] = [];
  const errors: string[] = [];
  const hooks: RuntimeHooks = {
    onDelta: () => {},
    onTool: () => {},
    onThinking: () => {},
    onCompleted: (_sessionId, _messageId, completion) => completions.push(completion),
    onError: (_sessionId, _messageId, error) => errors.push(error),
    askPermission: async (_sessionId, _messageId, ask) => {
      asks.push(ask);
      return "allow";
    },
    onPermission: (_sessionId, _messageId, event) => receipts.push(event),
    log: () => {},
  };
  return { hooks, asks, receipts, completions, errors };
}

async function inTemporaryWorkspace(run: (root: string) => Promise<void>): Promise<void> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "innocence-precheck-cancel-"));
  try {
    await run(root);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
}

function pendingClassifier(started: ReturnType<typeof deferred<void>>) {
  const requests: PermissionVerdictRequest[] = [];
  const service: PermissionVerdictService = {
    classify: async (request) => {
      requests.push(request);
      started.resolve();
      return new Promise((_, reject) => {
        request.signal?.addEventListener("abort", () => reject(new Error("cancelled")), { once: true });
      });
    },
  };
  return { classifier: createPermissionClassifier({ model: async () => ({}) as never, verdictService: service }), requests };
}

describe("runtime precheck cancellation", () => {
  it.each(["stop", "dispose"] as const)(
    "%s aborts an in-flight classifier without asking, executing, or emitting a receipt",
    async (action) => {
      await inTemporaryWorkspace(async (root) => {
        const recorded = harness();
        const started = deferred<void>();
        const { classifier, requests } = pendingClassifier(started);
        let executions = 0;
        const runtime = new HarnessRuntime({
          settings: () => ({ ...DEFAULT_SETTINGS, workspaceRoot: root, permissionClassifier: true }),
          hooks: recorded.hooks,
          pluginsForSession: () => [readToolPlugin(() => { executions += 1; })],
          permissionClassifierFor: () => classifier,
          providerFactory: () => createMockProvider({
            turns: [
              { toolCalls: [{ toolName: "Read", args: { path: "guide.md" } }] },
              { text: "must not continue" },
            ],
          }),
          sessionSpine: staticSpineSuite,
        });
        const send = runtime.send({
          sessionId: SESSION_ID,
          taskId: "",
          routeId: "main",
          text: "Read guide.md",
          messageId: "message-cancel",
        });
        try {
          await started.promise;
          expect(requests).toHaveLength(1);
          expect(requests[0]?.signal?.aborted).toBe(false);

          if (action === "stop") runtime.stop(SESSION_ID);
          else await runtime.dispose(SESSION_ID);
          await send;

          expect(requests[0]?.signal?.aborted).toBe(true);
          expect(recorded.asks).toEqual([]);
          expect(recorded.receipts).toEqual([]);
          expect(recorded.errors).toEqual([]);
          expect(executions).toBe(0);
          expect(recorded.completions).toHaveLength(1);
          expect(recorded.completions[0]).toMatchObject({ finishReason: "aborted", aborted: true });
        } finally {
          await runtime.disposeAll();
        }
      });
    },
  );
});

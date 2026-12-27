import { describe, expect, it } from "vitest";
import {
  PermissionEngine,
  type PermissionPrecheck,
} from "@innocenceharness/harness-permissions";
import {
  createPermissionClassifier,
  type PermissionClassifierOptions,
} from "../src/permission-classifier";

const request = {
  toolName: "Bash",
  resource: { action: "execute", kind: "command", scope: "npm test" },
  args: { command: "npm test" },
};
const meta = { readOnly: false, sideEffect: "process" as const };

function engineWith(
  classifyDetailed: () => Promise<PermissionPrecheck>,
  mode: "ask" | "plan" = "ask",
) {
  const asks: unknown[] = [];
  const engine = new PermissionEngine({
    mode,
    decider: {
      ask: async (pending) => {
        asks.push(pending);
        return "allow";
      },
    },
    classifier: {
      classify: async () => undefined,
      classifyDetailed,
    },
  });
  return { engine, asks };
}

describe("permission precheck priority and denial invalidation", () => {
  it("never invokes the classifier for a static deny even with a warm cache", async () => {
    let calls = 0;
    const { engine, asks } = engineWith(async () => {
      calls += 1;
      return { decision: "allow", reason: "warm verdict" };
    });
    await engine.resolve(request, meta);
    expect(calls).toBe(1);
    engine.addRules([{ name: "deny-command", match: () => "deny" }]);

    const denied = await engine.resolve(request, meta);

    expect(denied).toMatchObject({ decision: "deny", via: "denyRule" });
    expect(denied).not.toHaveProperty("precheck");
    expect(calls).toBe(1);
    expect(asks).toEqual([]);
  });

  it("never invokes the classifier for a plan submission, including after a warm cache", async () => {
    let calls = 0;
    const warmEngine = new PermissionEngine({
      mode: "ask",
      decider: { ask: async () => "allow" },
      classifier: {
        classify: async () => undefined,
        classifyDetailed: async () => {
          calls += 1;
          return { decision: "allow", reason: "warm verdict" };
        },
      },
    });
    await warmEngine.resolve(request, meta);
    expect(calls).toBe(1);
    const planEngine = new PermissionEngine({
      mode: "plan",
      decider: { ask: async () => "allow" },
      classifier: {
        classify: async () => undefined,
        classifyDetailed: async () => {
          calls += 1;
          return { decision: "allow", reason: "must not run" };
        },
      },
    });
    const planRequest = {
      toolName: "plan_submit",
      resource: { action: "submit", kind: "plan", scope: "plan" },
      args: { plan: "Keep plan approval human." },
    };

    const resolved = await planEngine.resolve(planRequest, meta);

    expect(resolved).toMatchObject({ decision: "allow", via: "ask" });
    expect(resolved).not.toHaveProperty("precheck");
    expect(calls).toBe(1);
  });

  it("does not reuse an automatic verdict after a new user denial", async () => {
    const calls: PermissionPrecheck[] = [];
    const classifyDetailed = async (): Promise<PermissionPrecheck> => {
      const call = calls.length + 1;
      calls.push({ decision: "allow", reason: `verdict ${call}` });
      return call === 1
        ? { decision: "ask", fallback: "undecided", reason: "human review" }
        : { decision: "deny", reason: `denied ${call}` };
    };
    const { engine } = engineWith(classifyDetailed);

    expect(await engine.resolve(request, meta)).toMatchObject({
      decision: "allow",
      via: "ask",
      precheck: { decision: "ask", fallback: "undecided" },
    });
    expect(await engine.resolve(request, meta)).toMatchObject({
      decision: "deny",
      via: "classifier",
      precheck: { decision: "deny", reason: "denied 2" },
    });

    expect(calls).toHaveLength(2);
  });

  it("performs a fresh model resolution after a user denial is added to the subject", async () => {
    let verdictCalls = 0;
    let modelCalls = 0;
    const service = {
      async classify() {
        verdictCalls += 1;
        return {
          verdict: verdictCalls === 2
            ? { decision: "allow" as const, reason: "automatic allow" }
            : { decision: "ask" as const, reason: "re-review required" },
          metadata: {} as never,
        };
      },
    };
    const classifier = createPermissionClassifier({
      model: async () => {
        modelCalls += 1;
        return {} as never;
      },
      verdictService: service,
    } satisfies PermissionClassifierOptions);
    let humanCalls = 0;
    const engine = new PermissionEngine({
      mode: "ask",
      decider: {
        ask: async () => {
          humanCalls += 1;
          return humanCalls === 1 ? "deny" : "allow";
        },
      },
      classifier,
    });

    expect(await engine.resolve(request, meta)).toMatchObject({
      decision: "deny",
      via: "ask",
      precheck: { decision: "ask", fallback: "undecided", reason: "re-review required" },
    });
    expect(await engine.resolve(request, meta)).toMatchObject({
      decision: "allow",
      via: "classifier",
      precheck: { decision: "allow", reason: "automatic allow" },
    });
    expect(await engine.resolve(request, meta)).toMatchObject({
      decision: "allow",
      via: "classifier",
      precheck: { decision: "allow", reason: "automatic allow" },
    });

    expect(humanCalls).toBe(1);
    expect(verdictCalls).toBe(2);
    expect(modelCalls).toBe(2);
  });
});

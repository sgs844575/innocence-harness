import { describe, expect, it } from "vitest";
import { Context } from "@innocenceharness/kernel";
import { ToolsPlugin, type Tool } from "@innocenceharness/harness-tools";
import {
  PermissionEngine,
  type PermissionAuditEntry,
  type PermissionClassificationInput,
  type PermissionRequest,
} from "@innocenceharness/harness-permissions";
import type { Delta, Provider } from "@innocenceharness/harness-providers";
import { textMessage, type HarnessEvent, type Message } from "@innocenceharness/harness-session";
import {
  createRunLoop,
  runLoop,
  type LoopOptions,
  type LoopRunOptions,
} from "../src";

const origins = [
  { kind: "main" },
  { kind: "subagent", childId: "child-1" },
  { kind: "teammate", childId: "child-2", routeId: "route-2" },
  { kind: "background", taskId: "task-1", routeId: "route-1" },
] as const;

interface Turn {
  text?: string;
  toolCalls?: Array<{ id?: string; toolName: string; args?: Record<string, unknown> }>;
}

function scriptedProvider(turns: Turn[]): Provider {
  let cursor = 0;
  return {
    id: "scripted",
    async *chat(): AsyncIterable<Delta> {
      const turn = turns[cursor];
      if (!turn) throw new Error("scripted provider exhausted its finite turns");
      cursor += 1;
      if (turn.text) yield { type: "text", text: turn.text };
      for (const [index, call] of (turn.toolCalls ?? []).entries()) {
        yield {
          type: "toolCall",
          id: call.id ?? `call-${cursor}-${index}`,
          toolName: call.toolName,
          args: call.args ?? {},
        };
      }
    },
  };
}

function fakeTool(name: string, readOnly: boolean): Tool & { calls: number } {
  const tool = {
    name,
    description: name,
    readOnly,
    sideEffect: readOnly ? ("none" as const) : ("paths" as const),
    parameters: { type: "object" },
    calls: 0,
    permissionResource: () => ({
      action: readOnly ? "read" : "write",
      kind: name === "PlanSubmitCall" ? "plan" : "test",
      scope: String(name).replace("Call", ""),
    }),
    async execute() {
      tool.calls += 1;
      return { content: `${name}:executed` };
    },
  };
  return tool;
}

async function setup(
  tools: Tool[],
  provider: Provider,
  permission: PermissionEngine,
  onEvent?: (event: HarnessEvent) => void,
) {
  const kernel = new Context();
  await kernel.plugin(ToolsPlugin);
  for (const tool of tools) kernel.tools.register(tool);
  const events: HarnessEvent[] = [];
  const history: Message[] = [];
  const loop = createRunLoop({
    tools: kernel.tools,
    provider,
    permission,
    history,
    systemPrompt: "test",
    workspaceRoot: "/tmp/ws",
    onEvent: (event) => {
      events.push(event);
      onEvent?.(event);
    },
  });
  return {
    events,
    history,
    run: (text: string, options: LoopRunOptions = {}) =>
      loop(textMessage("user", text), options),
  };
}

function resultsOf(history: Message[]) {
  return history.flatMap((message) =>
    message.parts.filter((part) => part.type === "toolResult"),
  );
}

function permissionEvents(events: HarnessEvent[]) {
  return events.filter((event) => event.type === "permission");
}


function toolResultEvents(events: HarnessEvent[]) {
  return events.filter((event) => event.type === "toolResult");
}

describe("G-04 loop origin propagation", () => {
  it.each(origins)("stamps $kind origin on permission requests and events", async (origin) => {
    const asked: PermissionRequest[] = [];
    const permission = new PermissionEngine({
      mode: "ask",
      decider: {
        ask: async (req) => {
          asked.push(req);
          return "allow";
        },
      },
    });
    const read = fakeTool("ReadCall", true);
    const { events, run } = await setup(
      [read],
      scriptedProvider([
        { toolCalls: [{ toolName: read.name, args: { path: "src/a.ts" } }] },
        { text: "done" },
      ]),
      permission,
    );

    await run("read it", { permissionOrigin: origin });

    expect(asked[0]?.origin).toEqual(origin);
    expect(permissionEvents(events)[0]).toMatchObject({ origin });
    const invocationId = events.find((event) => event.type === "toolCall")?.invocationId;
    expect(invocationId).toBeTruthy();
    if (origin.kind === "subagent") {
      expect(asked[0]?.invocationId).toBe(invocationId);
      expect(permissionEvents(events)[0]?.invocationId).toBe(invocationId);
    } else {
      expect(asked[0]).not.toHaveProperty("invocationId");
      expect(permissionEvents(events)[0]).not.toHaveProperty("invocationId");
    }
  });

  it("同一步复用模型调用 ID 时，子代理各工具仍按照自己的作用域、参数和预审结果执行", async () => {
    const executed = new Map<string, string>();
    const tools = ["FirstCall", "SecondCall"].map((name): Tool => ({
      ...fakeTool(name, true),
      permissionResource: (args) => ({ action: "read", kind: "path", scope: String(args.path) }),
      async execute(args, ctx) {
        const content = `${name} ${args.path}`;
        executed.set(ctx.scope.invocationId, content);
        return { content };
      },
    }));
    const permission = new PermissionEngine({
      mode: "ask",
      decider: { ask: async () => "deny" },
      classifier: {
        classify: async () => undefined,
        classifyDetailed: async ({ request }) => ({ decision: "allow", reason: `Review: ${request.resource.scope}` }),
      },
    });
    const calls = [
      { id: "shared", toolName: "FirstCall", args: { path: "a" } },
      { id: "shared", toolName: "SecondCall", args: { path: "b" } },
      { id: "shared", toolName: "FirstCall", args: { path: "c" } },
    ];
    const { events, history, run } = await setup(
      tools, scriptedProvider([{ toolCalls: calls }, { text: "done" }]), permission,
    );
    await run("read all", { permissionOrigin: origins[1] });

    const started = events.filter((event) => event.type === "toolCall");
    const decisions = permissionEvents(events);
    const finished = toolResultEvents(events);
    expect(new Set(started.map((event) => event.invocationId)).size).toBe(calls.length);
    expect(history[1]?.parts).toEqual(calls.map((call) => ({ type: "toolCall", ...call })));
    expect(JSON.stringify(history)).not.toContain("Review:");
    expect(JSON.stringify(history)).not.toContain("invocationId");
    for (const [index, { id, toolName, args }] of calls.entries()) {
      const invocationId = started[index]!.invocationId!;
      expect(invocationId).toBeTruthy();
      expect(started[index]).toMatchObject({ id, call: { toolName, args } });
      expect(decisions[index]).toMatchObject({
        id, toolName, invocationId,
        resolution: { precheck: { decision: "allow", reason: `Review: ${args.path}` } },
      });
      const content = `${toolName} ${args.path}`;
      expect(executed.get(invocationId)).toBe(content);
      expect(finished.find((event) => event.invocationId === invocationId))
        .toMatchObject({ toolCallId: id, content, resource: { scope: args.path } });
      expect(resultsOf(history)[index]).toMatchObject({ toolCallId: id, content });
    }
  });

  it("accepts permissionOrigin in the direct runLoop options and on concurrent calls", async () => {
    const asked: PermissionRequest[] = [];
    const permission = new PermissionEngine({
      mode: "ask",
      decider: {
        ask: async (req) => {
          asked.push(req);
          return "allow";
        },
      },
    });
    const tools = [fakeTool("FirstCall", true), fakeTool("SecondCall", true)];
    const kernel = new Context();
    await kernel.plugin(ToolsPlugin);
    for (const tool of tools) kernel.tools.register(tool);
    const events: HarnessEvent[] = [];
    const options: LoopOptions = {
      provider: scriptedProvider([{ toolCalls: tools.map((tool) => ({ toolName: tool.name })) }]),
      tools: kernel.tools,
      permission,
      systemPrompt: "test",
      workspaceRoot: "/tmp/ws",
      onEvent: (event) => events.push(event),
      permissionOrigin: origins[3],
    };

    await runLoop([], textMessage("user", "read both"), options);

    expect(asked.map((req) => req.toolName).sort()).toEqual(["FirstCall", "SecondCall"]);
    expect(asked.map((req) => req.origin)).toEqual([origins[3], origins[3]]);
    expect(asked.map((req) => req.toolCallId).sort()).toEqual(["call-1-0", "call-1-1"]);
    expect(new Set(asked.map((req) => req.toolCallId)).size).toBe(2);
    expect(permissionEvents(events).map((event) => event.origin)).toEqual([
      origins[3],
      origins[3],
    ]);
  });

  it("omits origin from old requests and permission events", async () => {
    const asked: PermissionRequest[] = [];
    const permission = new PermissionEngine({
      mode: "ask",
      decider: {
        ask: async (req) => {
          asked.push(req);
          return "allow";
        },
      },
    });
    const read = fakeTool("ReadCall", true);
    const { events, run } = await setup(
      [read],
      scriptedProvider([{ toolCalls: [{ toolName: read.name }] }, { text: "done" }]),
      permission,
    );

    await run("read it");

    expect(Object.hasOwn(asked[0]!, "origin")).toBe(false);
    expect(Object.hasOwn(permissionEvents(events)[0]!, "origin")).toBe(false);
    expect(asked[0]).not.toHaveProperty("invocationId");
    expect(permissionEvents(events)[0]).not.toHaveProperty("invocationId");
  });

  it("preserves a project resolution source on the permission event", async () => {
    const permission = new PermissionEngine({
      mode: "ask",
      decider: { ask: async () => "deny" },
    });
    permission.addRules([
      { name: "project read", source: "project", match: () => "allow" } as never,
    ]);
    const read = fakeTool("ReadCall", true);
    const { events, run } = await setup(
      [read],
      scriptedProvider([{ toolCalls: [{ toolName: read.name }] }, { text: "done" }]),
      permission,
    );

    await run("read it", { permissionOrigin: { kind: "main" } });

    expect(permissionEvents(events)[0]).toMatchObject({
      origin: { kind: "main" },
      resolution: { via: "allowRule", source: "project" },
    });
  });
});

describe("G-04 loop denial-note privacy", () => {
  it("keeps the original note verbatim only in the matching English tool result", async () => {
    const note = "  不要写入\n原因：这是原始用户附注  ";
    const asked: PermissionRequest[] = [];
    const audit: PermissionAuditEntry[] = [];
    const permission = new PermissionEngine({
      mode: "ask",
      decider: {
        ask: async (req) => {
          asked.push(req);
          return { response: "deny", note };
        },
      },
      audit: (entry) => audit.push(entry),
    });
    const write = fakeTool("WriteCall", false);
    const { events, history, run } = await setup(
      [write],
      scriptedProvider([
        { toolCalls: [{ toolName: write.name, args: { path: "src/a.ts" } }] },
        { text: "stopped" },
      ]),
      permission,
    );

    await run("write it", { permissionOrigin: { kind: "subagent", childId: "child-1" } });

    const result = resultsOf(history)[0]!;
    expect(result).toMatchObject({ type: "toolResult", toolCallId: "call-1-0", isError: true });
    expect(result.content).toContain("Permission denied");
    expect(result.content.slice(result.content.indexOf(note), result.content.indexOf(note) + note.length))
      .toBe(note);
    expect(result.content.match(/[\u4e00-\u9fff]/g)).toEqual(
      note.match(/[\u4e00-\u9fff]/g),
    );
    expect(write.calls).toBe(0);

    const permissionEvent = permissionEvents(events)[0]!;
    const resultEvent = toolResultEvents(events)[0]!;
    expect(resultEvent.content).toBe("Permission denied: askDenied");
    expect(JSON.stringify(permissionEvent)).not.toContain(note);
    expect(JSON.stringify(resultEvent)).not.toContain(note);
    expect(JSON.stringify(audit)).not.toContain(note);
    expect(JSON.stringify(asked)).not.toContain(note);
  });

  it("子代理拒绝附注只进入对应的模型工具结果，重复 ID 也不进入事件、预审和审计", async () => {
    const note = "private-child-denial-sentinel";
    const audit: PermissionAuditEntry[] = [];
    const inputs: PermissionClassificationInput[] = [];
    const permission = new PermissionEngine({
      mode: "ask",
      decider: { ask: async (req) => req.toolName === "FirstCall" ? { response: "deny", note } : "deny" },
      classifier: {
        classify: async (input) => {
          inputs.push(input);
          return undefined;
        },
      },
      audit: (entry) => audit.push(entry),
    });
    const tools = [fakeTool("FirstCall", true), fakeTool("SecondCall", true)];
    const { events, history, run } = await setup(tools, scriptedProvider([
      { toolCalls: tools.map((tool) => ({ id: "shared", toolName: tool.name })) },
      { text: "done" },
    ]), permission);
    await run("try both", { permissionOrigin: origins[1] });

    expect(resultsOf(history).map((part) => part.content)).toEqual([
      `Permission denied: askDenied\n\nUser note:\n${note}`, "Permission denied: askDenied",
    ]);
    expect(toolResultEvents(events).map((event) => event.content))
      .toEqual(["Permission denied: askDenied", "Permission denied: askDenied"]);
    expect(JSON.stringify({ events, inputs, audit })).not.toContain(note);
    expect(JSON.stringify(inputs)).not.toContain("invocationId");
  });

  it("keeps concurrent denial notes on their own call ids and never repeats them later", async () => {
    const notes = new Map([
      ["AlphaCall", "  甲：只拒绝本次\n保留换行  "],
      ["BetaCall", "\n乙：另一项理由  "],
    ]);
    const audit: PermissionAuditEntry[] = [];
    const answerCounts = new Map<string, number>();
    const permission = new PermissionEngine({
      mode: "ask",
      decider: {
        ask: async (req) => {
          const count = (answerCounts.get(req.toolName) ?? 0) + 1;
          answerCounts.set(req.toolName, count);
          if (count === 1) {
            return { response: "deny", note: notes.get(req.toolName) };
          }
          return { response: "deny" };
        },
      },
      audit: (entry) => audit.push(entry),
    });
    const tools = [fakeTool("AlphaCall", true), fakeTool("BetaCall", true)];
    const { events, history, run } = await setup(
      tools,
      scriptedProvider([
        { toolCalls: tools.map((tool) => ({ toolName: tool.name })) },
        { toolCalls: [{ toolName: tools[0]!.name }] },
        { text: "done" },
      ]),
      permission,
    );

    const third = await setup(
      tools,
      scriptedProvider([
        { toolCalls: [{ toolName: tools[0]!.name }] },
        { text: "done" },
      ]),
      permission,
    );
    await run("first turn");
    await third.run("later turn");

    const results = [...resultsOf(history), ...resultsOf(third.history)];
    expect(results).toHaveLength(4);
    for (const [index, tool] of tools.entries()) {
      const result = results[index]!;
      const note = notes.get(tool.name)!;
      expect(result.toolCallId).toBe(`call-1-${index}`);
      expect(result.content).toContain("Permission denied");
      expect(result.content.slice(result.content.indexOf(note), result.content.indexOf(note) + note.length))
        .toBe(note);
    }
    expect(results[2]!.content).not.toContain(notes.get("AlphaCall")!);
    expect(results[3]!.content).not.toContain(notes.get("AlphaCall")!);
    expect(results[2]!.content).not.toContain(notes.get("BetaCall")!);
    expect(results[3]!.content).not.toContain(notes.get("BetaCall")!);
    expect(results[2]!.content).toContain("Permission denied");
    expect(results[3]!.content).toContain("Permission denied");
    expect(JSON.stringify(audit)).not.toContain("原始用户附注");
    expect(JSON.stringify(audit)).not.toContain("另一项理由");
    expect(JSON.stringify([...events, ...third.events])).not.toContain(notes.get("AlphaCall")!);
    expect(JSON.stringify([...events, ...third.events])).not.toContain(notes.get("BetaCall")!);
  });

  it("does not leak denial notes into the next classifier input", async () => {
    const note = "private classifier boundary note";
    const classifierInputs: PermissionClassificationInput[] = [];
    const permission = new PermissionEngine({
      mode: "ask",
      decider: { ask: async () => ({ response: "deny", note }) },
      classifier: {
        classify: async (input) => {
          classifierInputs.push(input);
          return undefined;
        },
      },
    });
    const tool = fakeTool("ReadCall", true);
    const { run } = await setup(
      [tool],
      scriptedProvider([{ toolCalls: [{ toolName: tool.name }] }, { text: "done" }]),
      permission,
    );

    await run("read it");

    expect(classifierInputs[0]?.recentDenials).toEqual([]);
    expect(JSON.stringify(classifierInputs)).not.toContain(note);
  });

  it("keeps denial notes out of tool-call events and duplicate result events", async () => {
    const note = "unique private duplicate-event marker";
    const permission = new PermissionEngine({
      mode: "ask",
      decider: { ask: async () => ({ response: "deny", note }) },
    });
    const tool = fakeTool("ReadCall", true);
    const observed: HarnessEvent[] = [];
    const { events, run } = await setup(
      [tool],
      scriptedProvider([{ toolCalls: [{ toolName: tool.name }] }, { text: "done" }]),
      permission,
      (event) => observed.push(event),
    );

    await run("read it");

    expect(observed).toEqual(events);
    expect(JSON.stringify(observed.filter((event) =>
      event.type === "toolCall" || event.type === "permission" || event.type === "assistantMessage",
    ))).not.toContain(note);
  });
});

describe("G-04 plan-mode approval isolation", () => {
  it("approves A with allowSession and then asks for B without granting the later write", async () => {
    const asked: PermissionRequest[] = [];
    const answers = ["allowSession", "deny", "deny"] as const;
    const audit: PermissionAuditEntry[] = [];
    const permission = new PermissionEngine({
      mode: "plan",
      decider: {
        ask: async (req) => {
          asked.push(req);
          return answers[Math.min(asked.length - 1, answers.length - 1)]!;
        },
      },
      audit: (entry) => audit.push(entry),
    });
    const submit = fakeTool("PlanSubmitCall", true);
    const origin = origins[1];
    const { events, history, run } = await setup(
      [submit, fakeTool("WriteCall", false)],
      scriptedProvider([
        { toolCalls: [{ toolName: submit.name, args: { plan: "A" } }] },
        { toolCalls: [{ toolName: submit.name, args: { plan: "B" } }] },
        { toolCalls: [{ toolName: "WriteCall", args: { path: "src/a.ts" } }] },
        { text: "done" },
      ]),
      permission,
      (event) => {
        if (
          event.type === "permission" &&
          event.toolName === "PlanSubmitCall" &&
          event.resolution.via === "ask" &&
          event.resolution.decision === "allow"
        ) {
          permission.approvePlan();
        }
        if (
          event.type === "permission" &&
          event.toolName === "PlanSubmitCall" &&
          event.resolution.via === "ask" &&
          event.resolution.decision === "deny"
        ) {
          permission.setMode("ask");
        }
      },
    );

    await run("plan and write", { permissionOrigin: origin });

    expect(asked.map((req) => req.toolName)).toEqual([
      "PlanSubmitCall",
      "PlanSubmitCall",
      "WriteCall",
    ]);
    expect(asked.every((req) => req.origin !== undefined)).toBe(true);
    expect(permissionEvents(events).map((event) => event.origin)).toEqual([
      origin,
      origin,
      origin,
    ]);
    expect(resultsOf(history).map((result) => result.isError)).toEqual([
      undefined,
      true,
      true,
    ]);
    expect(audit).toHaveLength(3);
    const writeResolution = audit.find((entry) => entry.request.toolName === "WriteCall")!.resolution;
    expect(writeResolution.via).toBe("ask");
    expect(writeResolution.decision).toBe("deny");
  });

  it.each([
    ["session grant", true],
    ["project allow rule", false],
  ])("asks for A and B independently with an existing %s", async (_label, useGrant) => {
    const asked: PermissionRequest[] = [];
    const answers = ["allow", "deny", "deny"] as const;
    const audit: PermissionAuditEntry[] = [];
    const permission = new PermissionEngine({
      mode: "plan",
      decider: {
        ask: async (req) => {
          asked.push(req);
          return answers[Math.min(asked.length - 1, answers.length - 1)]!;
        },
      },
      audit: (entry) => audit.push(entry),
    });
    const submit = fakeTool("PlanSubmitCall", true);
    if (useGrant) {
      permission.grantSession("PlanSubmit\u0000read\u0000plan\u0000PlanSubmit");
    } else {
      permission.addRules([{ name: "project plans", source: "project", match: () => "allow" }]);
    }
    const origin = origins[1];
    const { events, history, run } = await setup(
      [submit, fakeTool("WriteCall", false)],
      scriptedProvider([
        { toolCalls: [{ toolName: submit.name, args: { plan: "A" } }] },
        { toolCalls: [{ toolName: submit.name, args: { plan: "B" } }] },
        { toolCalls: [{ toolName: "WriteCall", args: { path: "src/a.ts" } }] },
        { text: "done" },
      ]),
      permission,
      (event) => {
        if (
          event.type === "permission" &&
          event.toolName === "PlanSubmitCall" &&
          event.resolution.via === "ask" &&
          event.resolution.decision === "allow"
        ) {
          permission.approvePlan();
        }
        if (
          event.type === "permission" &&
          event.toolName === "PlanSubmitCall" &&
          event.resolution.via === "ask" &&
          event.resolution.decision === "deny"
        ) {
          permission.setMode("ask");
        }
      },
    );

    await run("plan and write", { permissionOrigin: origin });

    expect(asked.map((req) => req.toolName)).toEqual([
      "PlanSubmitCall",
      "PlanSubmitCall",
      ...(useGrant ? ["WriteCall"] : []),
    ]);
    expect(asked.every((req) => req.origin !== undefined)).toBe(true);
    expect(permissionEvents(events)).toHaveLength(3);
    expect(permissionEvents(events).map((event) => event.origin)).toEqual([
      origin,
      origin,
      origin,
    ]);
    expect(resultsOf(history).map((result) => result.isError)).toEqual([
      undefined,
      true,
      ...(useGrant ? [true] : [undefined]),
    ]);
    expect(audit).toHaveLength(3);
    const writeResolution = audit.find((entry) => entry.request.toolName === "WriteCall")!.resolution;
    expect(writeResolution).toMatchObject(
      useGrant
        ? { decision: "deny", via: "ask" }
        : { decision: "allow", via: "allowRule", source: "project" },
    );
  });
});

import { describe, expect, it } from "vitest";
import type { Message } from "@innocenceharness/harness-session";
import { createTurnWrites } from "../src/runtime-turn-writes";
import { decodeTranscript, encodeSessionMeta, encodeTurnV2, encodeTurnV3 } from "../src/transcript";
import type { RuntimeOptions } from "../src/runtime-types";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { DEFAULT_SETTINGS, HarnessRuntime, staticSpineSuite } from "../src";

const hooks: RuntimeOptions["hooks"] = {
  log() {}, onDelta() {}, onTool() {}, onThinking() {}, onCompleted() {}, onError() {}, askPermission: async () => "deny",
};
const input = { type: "text" as const, text: "note" };
const when = "2026-01-01T00:00:00.000Z";
const session = { sessionId: "chat", routeId: "main", taskId: "", messageId: "turn" };
const clone = (): Message => ({ role: "user", parts: [{ ...input }] });
async function isolated(work: (file: string) => Promise<void>) {
  const root = await mkdtemp(path.join(os.tmpdir(), "turn-input-"));
  try { await work(path.join(root, "chat.jsonl")); }
  finally { await rm(root, { recursive: true, force: true }); }
}

describe("输入原件注记", () => {
  it("首行不写回执，快照与增量仅保存已核实的注记，原历史不变", () => isolated(async file => {
    const type = "observed";
    const forged = { type, claimed: true };
    const options: RuntimeOptions = {
      hooks, settings: () => DEFAULT_SETTINGS, pluginsForSession: () => [], transcriptFileFor: () => file,
      inputRecord: {
        type, receipt: (_turn, message) => message.parts.includes(input) ? { index: message.parts.indexOf(input) } : undefined,
      },
    };
    const history: Message[] = [];
    const request = { ...session, text: { role: "user", parts: [{ ...input }, forged] } as Message };
    const run = createTurnWrites(options, request, "main", history);
    await run.prompt();
    expect(await readFile(file, "utf8")).not.toContain(type);
    history.push({ role: "user", parts: [input] });
    await run.enqueue();
    history.push({ ...clone(), preservedParts: [forged] } as Message);
    await run.enqueue();
    const decoded = decodeTranscript(await readFile(file, "utf8"));
    expect(decoded.history[0].preservedParts).toEqual([{ type, index: 0 }]);
    expect(decoded.history[1].preservedParts).toBeUndefined();
    expect(history[0]).not.toHaveProperty("preservedParts");
    expect(history[0].parts[0]).toBe(input);
  }));

  it("按非主路由逐条核对真实消息轮次", () => {
    const line = (turnId: string) => encodeTurnV3({
      turnId, routeId: "branch", at: when, eventId: turnId, parentTurnId: null,
      checkpointId: "p", messages: [clone(), clone()],
    });
    const decoded = decodeTranscript(line("one") + line("two"), { routeMessageTurns: true });
    expect(decoded.routes.get("branch")?.messageTurns).toEqual(["one", "one", "two", "two"]);
  });

  it.each([true, false])("真实旧轮次阻止重复，纯分叉种子仅在第一次运行加载 %s", fork => isolated(async file => {
    const meta = { id: "chat", createdAt: 1, title: "chat", ...(fork && { forkedFrom: { sessionId: "source" } }) };
    await writeFile(file, encodeSessionMeta(meta, when) + encodeTurnV2(fork ? "fork_seed" : "first", when, [clone()]), "utf8");
    const reused: boolean[] = [];
    const runtime = new HarnessRuntime({
      settings: () => DEFAULT_SETTINGS, transcriptFileFor: () => file, sessionSpine: staticSpineSuite,
      inputRecord: { type: "observed", receipt: () => undefined },
      hooks,
      pluginsForSession: ctx => {
        reused.push(!!ctx.continuation);
        return [{ name: "adjusted", activate(ports) { ports.registerProvider({ id: "test", async *chat() { yield { type: "text", text: "ok" }; } }); } }];
      },
    });
    try {
      const send = (messageId: string) => runtime.send({ ...session, messageId, text: messageId });
      await send("new");
      await runtime.dispose("chat");
      await send("continued");
      runtime.rewindHistory("chat", fork ? 1 : 0);
      await send("redone");
      expect(reused).toEqual([!fork, true, false]);
    } finally { await runtime.disposeAll(); }
  }));
});

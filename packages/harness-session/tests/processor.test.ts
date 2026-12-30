import { expect, expectTypeOf, it } from "vitest";
import { processMessage, type MessageProcessorContext } from "../src/processor";
import { textMessage, type Message } from "../src/types";

it("runs processors by order and keeps registration order for ties", async () => {
  const calls: string[] = [];
  const processors = [
    { name: "late", order: 20, process: async (m: any) => { calls.push("late"); return m; } },
    { name: "first-a", order: 10, process: async (m: any) => { calls.push("first-a"); return m; } },
    { name: "first-b", order: 10, process: async (m: any) => { calls.push("first-b"); return m; } },
  ];

  await processMessage(textMessage("user", "hello"), processors, {
    signal: new AbortController().signal,
    provider: { id: "test", chat: async function* () {} },
    scope: { sessionId: "s1" },
  });

  expect(calls).toEqual(["first-a", "first-b", "late"]);
});

it("stops before history mutation when a processor fails", async () => {
  const error = new Error("processor failed");
  await expect(processMessage(
    textMessage("user", "hello"),
    [{ name: "broken", order: 0, process: async () => { throw error; } }],
    {
      signal: new AbortController().signal,
      provider: { id: "test", chat: async function* () {} },
      scope: { sessionId: "s1" },
    },
  )).rejects.toBe(error);
});

it("keeps history an optional read-only context member (type-level gate)", () => {
  // Optional: contexts built without a history accessor stay valid (the two
  // tests above construct exactly such contexts). Read-only: the accessor
  // hands back a readonly view, never the mutable ledger itself.
  expectTypeOf<MessageProcessorContext["history"]>().toEqualTypeOf<
    (() => readonly Message[]) | undefined
  >();
});

it("登记端口出错不改变消息，也不让迟到的请求再次登记", async () => {
  const part = { type: "text" as const, text: "note" };
  const input = textMessage("user", "input");
  let late: (() => void) | undefined;
  let observed = 0;
  const output = await processMessage(input, [{
    name: "append", order: 1,
    async process(message, context) {
      late = () => context.onInputAppended?.(part, () => {});
      late();
      late();
      return { ...message, parts: [...message.parts, part] };
    },
  }], {
    signal: new AbortController().signal,
    provider: { id: "test", chat: async function* () {} },
    scope: { sessionId: "s1" },
    onInputAppended() {
      if (++observed === 1) throw new Error("registration error");
      return Promise.reject(new Error("async registration error"));
    },
  });
  late?.();
  expect(observed).toBe(2);
  expect(output.parts).toEqual([...input.parts, part]);
});

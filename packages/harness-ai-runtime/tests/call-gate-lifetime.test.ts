import { getEventListeners } from "node:events";
import type { LanguageModelV3StreamPart as Part } from "@ai-sdk/provider";
import type { ModelCallGate, ModelCallReceipt, ProviderModel } from "@innocenceharness/harness-providers";
import { MockLanguageModelV3 } from "ai/test";
import { describe, expect, it, vi } from "vitest";
import { createStructuredOutputPort, streamOneHarnessStep } from "../src";
import { modelCalls } from "../src/model-calls";
import { requestModel } from "../src/step-model";
import { z } from "zod";

function deferred<T = void>() {
  let release!: (value: T) => void;
  const promise = new Promise<T>((resolve) => { release = resolve; });
  return { release, promise };
}

const messages = [{ role: "user" as const, parts: [{ type: "text" as const, text: "Begin." }] }];

function fixture() {
  const finish = vi.fn<ModelCallReceipt["finish"]>().mockResolvedValue(undefined);
  const cancel = vi.fn<ModelCallReceipt["cancel"]>().mockResolvedValue(undefined);
  const begin = vi.fn<ModelCallGate["begin"]>().mockResolvedValue({ finish, cancel });
  const controller = new AbortController();
  const sent = deferred();
  const later = deferred();
  const sourceCancelled = vi.fn();
  const stream = new ReadableStream<Part>({
    pull(c) {
      c.enqueue({ type: "text-start", id: "a" });
      c.enqueue({ type: "text-delta", id: "a", delta: "first" });
      return new Promise<void>(() => {});
    },
    cancel: sourceCancelled,
  });
  const value = new MockLanguageModelV3({
    doGenerate: async () => {
      sent.release();
      await later.promise;
      throw new Error("late failure");
    },
    doStream: async () => {
      sent.release();
      await later.promise;
      return { stream };
    },
  });
  const carrier: ProviderModel = { value, callGate: { begin }, providerId: "p", modelId: "m" };
  async function send(path: string) {
    const signal = controller.signal;
    if (path === "structured") {
      return createStructuredOutputPort().generate({ model: carrier, messages, schema: z.object({}), signal })
        .catch((error) => [error.code]);
    }
    const model = { ...carrier, capabilities: { streaming: path !== "single" } };
    const events = [];
    for await (const event of streamOneHarnessStep({ model, messages, tools: [], system: "Answer.", signal })) {
      events.push(event.type);
    }
    return events;
  }
  return {
    controller, send, begin, finish, cancel, sent, later, sourceCancelled, stream, carrier, value,
  };
}

describe("单次调用的收尾边界", () => {
  it.each(["single", "structured", "stream"])("准入挂起时取消 %s，迟到后回收授权", async (path) => {
    const { begin, send, controller, value, finish, cancel } = fixture();
    const waiting = deferred();
    const receipt = deferred<ModelCallReceipt>();
    begin.mockImplementationOnce(() => { waiting.release(); return receipt.promise; });
    const pending = send(path);
    await waiting.promise;
    controller.abort();
    await pending;
    expect(finish).not.toHaveBeenCalled();
    expect(cancel).not.toHaveBeenCalled();
    receipt.release({ finish, cancel });
    await receipt.promise;
    expect(cancel).toHaveBeenCalledOnce();
    expect(value.doGenerateCalls.length + value.doStreamCalls.length).toBe(0);
  });

  it.each(["single", "structured", "stream"])("已调用后 %s 挂起，停止不等迟到响应，结算一次并释放迟到流", async (path) => {
    const { send, controller, sent, finish, cancel, later, sourceCancelled } = fixture();
    const pending = send(path);
    await sent.promise;
    controller.abort();
    await pending;
    expect(finish).toHaveBeenCalledExactlyOnceWith(undefined);
    expect(cancel).not.toHaveBeenCalled();
    later.release();
    await new Promise((resolve) => setImmediate(resolve));
    expect(sourceCancelled).toHaveBeenCalledTimes(path === "stream" ? 1 : 0);
    expect(finish).toHaveBeenCalledOnce();
  });

  it.each(["abort", "return"])("读流途中 %s 不等上游挂起的取消回执，读锁和计量释放", async (mode) => {
    const { carrier, finish, stream, later, sourceCancelled, controller } = fixture();
    sourceCancelled.mockImplementationOnce(() => new Promise(() => {}));
    later.release();
    const operation = streamOneHarnessStep({ model: carrier, messages, tools: [], system: "Answer.", signal: controller.signal });
    expect((await operation.next()).value).toMatchObject({ type: "text", text: "first" });
    if (mode === "abort") controller.abort();
    await operation.return(undefined);
    expect(sourceCancelled).toHaveBeenCalledOnce();
    expect(stream.locked).toBe(false);
    expect(finish).toHaveBeenCalledExactlyOnceWith(undefined);
    expect(getEventListeners(controller.signal, "abort")).toHaveLength(0);
  });

  it("已取得流但消费方未读取，关闭请求时仍结清并回收", async () => {
    const { carrier, finish, stream, later, sourceCancelled } = fixture();
    const calls = modelCalls(carrier)!;
    const value = requestModel(carrier, false, calls);
    if (typeof value === "string" || value.specificationVersion !== "v3") throw new Error("Invalid fixture");
    later.release();
    const output = await value.doStream({ prompt: [] });
    expect(output.stream.locked).toBe(false);
    await calls.close();
    await calls.close();
    expect(stream.locked).toBe(false);
    expect(sourceCancelled).toHaveBeenCalledOnce();
    expect(finish).toHaveBeenCalledExactlyOnceWith(undefined);
  });

  it("流一直没有结束，显式停止仍可清理并收回请求", async () => {
    const { send, controller, sent, later, finish, stream, sourceCancelled } = fixture();
    later.release();
    const pending = send("stream");
    await sent.promise;
    await new Promise((resolve) => setImmediate(resolve));
    controller.abort();
    await pending;
    expect(stream.locked).toBe(false);
    expect(sourceCancelled).toHaveBeenCalledOnce();
    expect(finish).toHaveBeenCalledExactlyOnceWith(undefined);
  });
});

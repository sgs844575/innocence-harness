import type { CacheReport } from "@innocenceharness/harness-context-meter";
import { cacheReport } from "./cache-report";
import { addAbortListener } from "node:events";
import type {
  LanguageModelV3GenerateResult, LanguageModelV3StreamPart, LanguageModelV3StreamResult, LanguageModelV3Usage,
} from "@ai-sdk/provider";
import type { ModelCallReceipt, ProviderModel, UsageMetadata } from "@innocenceharness/harness-providers";
import type { ProviderProtocol } from "./model-factory";
import { hasUsage, toStreamUsageMetadata, toUsageMetadata } from "./metadata";
import { outputAfterUsage } from "./model-output";
import { modelProtocolOf } from "./request-options";

type Finish = (result?: { usage?: UsageMetadata; cache: CacheReport }) => Promise<void>;
type FinalPart = Extract<LanguageModelV3StreamPart, { type: "finish" }>;
type Send<T> = () => PromiseLike<T>;
const unavailable = () => new Error("Model request unavailable");
const stopped = () => new DOMException("Model request stopped", "AbortError");

/** 只交付规范用量。即使底层接口补零，也按协议核验是否有实际报告。 */
function counts(usage: LanguageModelV3Usage, protocol?: ProviderProtocol, part?: FinalPart, uncovered = false, cacheUncovered = false) {
  const normalized = {
    inputTokens: usage?.inputTokens?.total,
    outputTokens: usage?.outputTokens?.total,
    inputTokenDetails: { cacheReadTokens: usage?.inputTokens?.cacheRead },
    outputTokenDetails: { reasoningTokens: usage?.outputTokens?.reasoning },
    totalTokens: undefined,
    raw: usage?.raw,
  };
  const result = part ? toStreamUsageMetadata(
    normalized, protocol, part.providerMetadata?.anthropic?.usage, part.finishReason.unified, part.finishReason.raw,
    true, uncovered,
  ) : toUsageMetadata(normalized, protocol);
  const cache = cacheReport(normalized, protocol, part && {
    reported: part.providerMetadata?.anthropic?.usage, reason: part.finishReason.unified,
    rawReason: part.finishReason.raw, uncovered: cacheUncovered,
  });
  const valid = hasUsage(result) && Object.values(result).every(n => n === undefined || (Number.isSafeInteger(n) && n >= 0));
  return { cache, usage: valid ? result : undefined };
}

/** 端口可能忽略中止。调用者可立即退出，迟到的许可或尚未读取的响应由本次调用收回。 */
async function waitFor<T>(operation: PromiseLike<T>, signal: AbortSignal, discard?: (value: T) => Promise<void> | undefined) {
  const pending = Promise.resolve(operation);
  const aborted = Symbol();
  let listener: ReturnType<typeof addAbortListener> | undefined;
  try {
    const value = await Promise.race([
      pending,
      new Promise<typeof aborted>((resolve) => {
        listener = addAbortListener(signal, () => resolve(aborted));
      }),
    ]);
    if (value !== aborted) return value;
    if (discard) void pending.then(discard).catch(() => {});
    throw stopped();
  } finally {
    listener?.[Symbol.dispose]();
  }
}

function observeStream(
  source: ReadableStream<LanguageModelV3StreamPart>, signal: AbortSignal, finish: Finish, protocol?: ProviderProtocol,
) {
  const reader = source.getReader();
  let ended = false;
  let uncovered = false;
  let cacheUncovered = false;
  let listener: ReturnType<typeof addAbortListener>;
  function release() {
    if (ended) return;
    ended = true;
    listener[Symbol.dispose]();
    // 供应端的取消回执也可能挂起。只等待计量结算，不持有其读锁。
    void reader.cancel().catch(() => {});
    reader.releaseLock();
  }

  return new ReadableStream<LanguageModelV3StreamPart>({
    start(controller) {
      listener = addAbortListener(signal, () => {
        release();
        void finish().then(() => controller.error(stopped()), (error) => controller.error(error));
      });
    },
    async pull(controller) {
      try {
        const { value, done } = await reader.read();
        if (ended) return;
        // 错误片段之后仍可能有单独的终态及用量。只有可信终帧或实际结束才能结清。
        if (done) {
          release();
          await finish();
          controller.close();
        } else if (value.type === "finish") {
          const usage = counts(value.usage, protocol, value, uncovered, cacheUncovered);
          release();
          await finish(usage);
          controller.enqueue(value);
          controller.close();
        } else {
          uncovered = outputAfterUsage(protocol, value, uncovered);
          cacheUncovered = outputAfterUsage(protocol, value, cacheUncovered, "cache");
          controller.enqueue(value);
        }
      } catch (error) {
        release();
        await finish();
        throw error;
      }
    },
    cancel() {
      release();
      return finish();
    },
  });
}

export type ModelCalls = NonNullable<ReturnType<typeof modelCalls>>;

/** 每次请求独占生命周期，每次底层尝试单独领取回执，重试前必须结清上一次。 */
export function modelCalls(model: ProviderModel, onCacheReport?: (report: CacheReport) => void) {
  const gate = model.callGate;
  if (gate === undefined && (!onCacheReport || (model.value as { specificationVersion?: string } | null)?.specificationVersion !== "v3")) return;
  const protocol = modelProtocolOf(model);
  const lifetime = new AbortController();
  const open = new Set<Finish>();

  async function invoke<T>(
    send: Send<T>, external: AbortSignal | undefined,
    observe: (result: T, signal: AbortSignal, finish: Finish) => T | Promise<T>,
    discard?: (result: T) => Promise<void>,
  ): Promise<T> {
    const signal = external ? AbortSignal.any([external, lifetime.signal]) : lifetime.signal;
    let receipt: ModelCallReceipt | undefined;
    try {
      signal.throwIfAborted();
      if (gate !== undefined) receipt = await waitFor(gate.begin(signal), signal, (late) => late?.cancel());
      if (signal.aborted) {
        await receipt?.cancel();
        throw stopped();
      }
      if (receipt !== undefined && (typeof receipt.finish !== "function" || typeof receipt.cancel !== "function")) {
        if (typeof receipt.cancel === "function") await receipt.cancel();
        throw unavailable();
      }
    } catch {
      throw signal.aborted ? stopped() : unavailable();
    }
    if (!receipt && !onCacheReport) return send();

    const claim = receipt;
    let settlement: Promise<void> | undefined;
    function finish(result?: { usage?: UsageMetadata; cache: CacheReport }): Promise<void> {
      // 同一次派发只结清一次，未派发的准入拒绝和预先取消不会到达此处。
      return settlement ??= Promise.resolve().then(() => {
        try { onCacheReport?.(result?.cache ?? { status: "missing" }); }
        catch { /* 统计失败不能触发重试或阻止已有预算回执结清。 */ }
        return claim?.finish(result?.usage);
      })
        .catch(() => { throw unavailable(); })
        .finally(() => open.delete(finish));
    }
    open.add(finish);
    try {
      const result = await waitFor(send(), signal, discard);
      return await observe(result, signal, finish);
    } catch (error) {
      await finish();
      throw error;
    }
  }

  return {
    generate(send: Send<LanguageModelV3GenerateResult>, signal?: AbortSignal) {
      return invoke(send, signal, async (result, _signal, finish) => {
        await finish(counts(result.usage, protocol));
        return result;
      });
    },
    stream(send: Send<LanguageModelV3StreamResult>, signal?: AbortSignal) {
      return invoke(send, signal, (result, signal, finish) => ({
        ...result, stream: observeStream(result.stream, signal, finish, protocol),
      }), (late) => late.stream.cancel());
    },
    async close() {
      // 包含上层提前退出、取得流之后未开始消费的路径。
      lifetime.abort();
      await Promise.allSettled([...open].map((finish) => finish()));
    },
  };
}

import { addAbortListener } from "node:events";
import { breakdownFromRequest, calibrate } from "@innocenceharness/harness-context-meter";
import type { Provider, ProviderStep } from "@innocenceharness/harness-providers";
import { ContextManager, requestOverhead, type Message } from "@innocenceharness/harness-session";
import { isAbortError } from "@innocenceharness/harness-tools";
import type { LoopOptions } from "./loop";
import { providerForCompaction, runModelStep, type ModelStepOutput } from "./model-step";
import { modelForStep, requestPolicy, type RequestPolicy } from "./request-policy";
import type { TurnUsage } from "./turn-usage";

type Resolve = NonNullable<Provider["resolveStep"]>;
const unavailable = () => new Error("Model configuration unavailable");

async function release(step: ProviderStep): Promise<void> {
  try {
    await step.release?.();
  } catch {
    // 清理异常可能包含凭据，且不得遮蔽已经收到的模型结果。
  }
}

/** 停止时不等待尚未交付的工厂；迟到的对象归本次调用负责释放，不进入下一步。 */
async function acquire(resolve: Resolve, signal?: AbortSignal): Promise<ProviderStep | undefined> {
  if (signal?.aborted) return;
  let cancellation: ReturnType<typeof addAbortListener> | undefined;
  try {
    const pending = Promise.resolve(resolve(signal));
    const stopped = Symbol();
    const step = !signal ? await pending : await Promise.race([
      pending,
      new Promise<typeof stopped>((done) => {
        cancellation = addAbortListener(signal, () => done(stopped));
      }),
    ]);
    if (step === stopped) {
      void pending.then(release, () => {});
      return;
    }
    if (!step) throw unavailable();
    return step;
  } catch (error) {
    if (signal?.aborted || isAbortError(error)) return;
    throw unavailable();
  } finally {
    cancellation?.[Symbol.dispose]();
  }
}

function snapshot(step: ProviderStep) {
  try {
    const { provider } = step;
    if (!provider?.id || typeof provider.chat !== "function") throw unavailable();
    return { provider, policy: requestPolicy(provider, undefined, step) };
  } catch {
    throw unavailable();
  }
}

async function perform(
  opts: LoopOptions, usage: TurnUsage, history: Message[], output: ModelStepOutput,
  provider: Provider, policy: RequestPolicy, dynamic: boolean,
) {
  const { systemPrompt, signal, onEvent, telemetry, resolveAttachment } = opts;
  const specs = policy.tools ? opts.tools.specs() : [];
  const overhead = requestOverhead(systemPrompt, specs);
  // 选页后可能切换了提供方。必须先核对本次尚未回复的输入，不能先压缩或以图片占位文字发出。
  let start = history.length;
  while (start && history[start - 1]!.role === "user") start--;
  const incoming = history.slice(start);
  if (incoming.some((message) => message.parts.some((part) => part.type === "attachment" &&
      part.source.mediaType === "application/pdf" && part.representations.some((item) => item.kind === "image")))) {
    const model = policy.model?.capabilities?.inputImage;
    const service = provider.capabilities?.inputImage;
    const supportsImages = dynamic ? policy.limits?.inputImage === true :
      model !== false && service !== false && (model === true || service === true);
    if (!supportsImages || !resolveAttachment) throw new Error("The selected pages require an image-capable model.");
    modelForStep(policy, incoming, overhead);
  }
  const manager = opts.compactor ?? (policy.limits && new ContextManager());
  const summary = providerForCompaction(provider, policy, usage, telemetry);
  // 超限时可能在附件转换后才发现错误，成功前不替换会话历史。
  const before = history.length;
  const messages = policy.limits ? [...history] : history;
  const compacted = await manager?.maybeCompact(messages, summary, signal, overhead, policy.limits);
  const removedMessages = before - messages.length + 1;
  if (compacted && messages === history) onEvent({ type: "compaction", removedMessages });
  if (signal?.aborted) return;

  const model = modelForStep(policy, messages, overhead);
  const breakdown = breakdownFromRequest({
    systemSegments: {
      prompt: systemPrompt,
      ...(opts.systemSegments?.skills ? { skills: opts.systemSegments.skills } : {}),
    },
    tools: specs.map(({ name, description, parameters }) => ({
      name, schemaText: description + "\n" + JSON.stringify(parameters ?? {}),
    })),
    messages,
  });
  const primary = usage.beginStep();
  const inputImage = dynamic ? policy.limits?.inputImage : undefined;
  const step = await runModelStep({
    usage: primary,
    provider,
    model,
    allowTools: policy.tools,
    inputImage,
    system: systemPrompt,
    messages,
    tools: specs,
    signal,
    output,
    telemetry,
    resolveAttachment: dynamic && resolveAttachment ? (part) => resolveAttachment(part, inputImage) : resolveAttachment,
  });
  const actual = step.metadata?.usage?.inputTokens;
  if (actual !== undefined && Number.isSafeInteger(actual) && actual >= 0) {
    const snapshot = calibrate(breakdown, actual, { modelId: model?.modelId });
    snapshot.cache = usage.takeCache() ?? snapshot.cache;
    onEvent({
      type: "contextUsage",
      ...(model && { providerId: model.providerId, contextWindow: policy.limits?.contextWindow }),
      snapshot,
    });
  }
  if (!step.aborted && !step.error && compacted && messages !== history) {
    history.splice(0, before, ...messages);
    onEvent({ type: "compaction", removedMessages });
  }
  return { step, primary, parallel: policy.parallel };
}

/** 每次模型步都先取快照。工具调度只保留本次响应的并发策略，不延长提供方生命周期。 */
export function createStepRunner(opts: LoopOptions, usage: TurnUsage) {
  const { provider, signal } = opts;
  let resolve: Resolve | undefined;
  try {
    resolve = provider.resolveStep?.bind(provider);
  } catch {
    return async () => { throw unavailable(); };
  }
  const fixed = !resolve && requestPolicy(provider, opts.compactor);
  return async (history: Message[], output: ModelStepOutput) => {
    let handle: ProviderStep | undefined;
    try {
      if (fixed) return await perform(opts, usage, history, output, provider, fixed, false);
      handle = await acquire(resolve!, signal);
      if (!handle || signal?.aborted) return;
      const current = snapshot(handle);
      return await perform(opts, usage, history, output, current.provider, current.policy, true);
    } finally {
      if (handle) await release(handle);
      // 摘要之后本步可能未发出，或实际调用没有可用输入数，均不可替换上次容量。
      const cache = usage.takeCache();
      if (cache) opts.onEvent({ type: "cacheUsage", cache });
    }
  };
}

import type { ProviderModel } from "@innocenceharness/harness-providers";
import {
  createPermissionVerdictService,
  createStructuredOutputPort,
  PermissionVerdictSchema,
  type PermissionVerdictResult,
  type PermissionVerdictService,
} from "@innocenceharness/harness-ai-runtime";
import type {
  PermissionClassification,
  PermissionClassificationInput,
  PermissionClassifier,
  PermissionDenialNote,
  PermissionPrecheck,
} from "@innocenceharness/harness-permissions";

/** 单次评估硬超时：到点中止并回落用户询问（fail-closed）。 */
const DEFAULT_TIMEOUT_MS = 20_000;
/** 请求签名缓存上限（FIFO 淘汰）：同一持久化请求不重复花钱。 */
const CACHE_LIMIT = 128;
const TIMED_OUT = Symbol("permission-classifier-timeout");
const ABORTED = Symbol("permission-classifier-abort");
const ERROR_PRECHECK: PermissionPrecheck = { decision: "ask", fallback: "error" };
const TIMEOUT_PRECHECK: PermissionPrecheck = { decision: "ask", fallback: "timeout" };

export interface PermissionClassifierOptions {
  /** 会话模型（惰性 getter 仿 automation candidateModel 先例）。 */
  model: ProviderModel | (() => Promise<ProviderModel>);
  /** 测试缝：缺省用结构化输出端口构建判定服务。 */
  verdictService?: PermissionVerdictService;
  timeoutMs?: number;
  log?(level: "info" | "warn" | "error", msg: string, data?: unknown): void;
}

/** 键序稳定的 JSON：参数键插入顺序不影响签名。 */
function stableStringify(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  if (value && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) =>
      a < b ? -1 : a > b ? 1 : 0,
    );
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableStringify(v)}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

/** 仅保留实际发给模型的拒绝摘要；私有附注与原始拒绝参数不进入签名。 */
function denialSubject(note: PermissionDenialNote) {
  return {
    toolName: note.toolName,
    resource: note.resource,
    via: note.via,
    reason: note.reason,
  };
}

/** 缓存键与实际模型主题完全同源，键序稳定，设置版本由会话重建负责。 */
function signatureOf(input: PermissionClassificationInput): string {
  return stableStringify({
    toolName: input.request.toolName,
    resource: input.request.resource,
    args: input.request.args,
    readOnly: input.tool.readOnly,
    sideEffect: input.tool.sideEffect,
    recentDenials: input.recentDenials.map(denialSubject),
  });
}

/** 错误只保留安全名称，绝不把提供方载荷或密钥带进回落原因与日志。 */
function safeErrorName(error: unknown): string {
  if (error instanceof Error && /^[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(error.name)) return error.name;
  return "UnknownError";
}

/**
 * Host adapter (S3): one ask-boundary classifier over the verdict service —
 * bounded timeout, bounded request-signature cache, and a fail-closed
 * contract. Detailed results distinguish no opinion, timeout and failure;
 * both entry points share one bounded cache of allow/deny verdicts only.
 */
export function createPermissionClassifier(options: PermissionClassifierOptions): PermissionClassifier {
  const verdict = options.verdictService ?? createPermissionVerdictService(createStructuredOutputPort());
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const cache = new Map<string, PermissionClassification>();
  const remember = (key: string, value: PermissionClassification): void => {
    cache.set(key, value);
    if (cache.size > CACHE_LIMIT) {
      const oldest = cache.keys().next().value;
      if (oldest !== undefined) cache.delete(oldest);
    }
  };
  const unavailable = (
    detailed: boolean,
    fallback: "error" | "timeout",
    data?: unknown,
  ): PermissionClassification | PermissionPrecheck | undefined => {
    options.log?.("warn", "permission classifier unavailable; escalating to user", {
      fallback,
      ...(data !== undefined ? { error: data } : {}),
    });
    if (!detailed) return undefined;
    return fallback === "timeout" ? TIMEOUT_PRECHECK : ERROR_PRECHECK;
  };

  const evaluate = async (
    input: PermissionClassificationInput,
    signal: AbortSignal | undefined,
    detailed: boolean,
  ): Promise<PermissionClassification | PermissionPrecheck | undefined> => {
    if (signal?.aborted) return unavailable(detailed, "error", "AbortError");
    const key = signatureOf(input);
    const cached = cache.get(key);
    if (cached !== undefined && !signal?.aborted) {
      return detailed ? { ...cached, cached: true } : { ...cached };
    }

    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let timedOut = false;
    let onAbort: (() => void) | undefined;
    const timeout = new Promise<typeof TIMED_OUT>((resolve) => {
      timer = setTimeout(() => {
        timedOut = true;
        controller.abort();
        resolve(TIMED_OUT);
      }, timeoutMs);
    });
    const aborted = signal
      ? new Promise<typeof ABORTED>((resolve) => {
          onAbort = () => {
            controller.abort();
            resolve(ABORTED);
          };
          signal.addEventListener("abort", onAbort, { once: true });
        })
      : undefined;
    const work = (async (): Promise<PermissionVerdictResult> => {
      const modelReady =
        typeof options.model === "function" ? options.model() : Promise.resolve(options.model);
      const model = await modelReady;
      // 超时或取消后，迟到的模型解析不得再发起付费判定。
      if (controller.signal.aborted || signal?.aborted) {
        throw new Error("permission classifier aborted");
      }
      return verdict.classify({
        model,
        subject: {
          toolName: input.request.toolName,
          resource: { ...input.request.resource },
          args: input.request.args,
          readOnly: input.tool.readOnly,
          sideEffect: input.tool.sideEffect,
          recentDenials: input.recentDenials.map((note) => ({
            ...denialSubject(note),
            resource: { ...note.resource },
          })),
        },
        signal: controller.signal,
      });
    })();

    try {
      const result = await Promise.race([
        work,
        timeout,
        ...(aborted ? [aborted] : []),
      ]);
      if (result === ABORTED || signal?.aborted) return unavailable(detailed, "error", "AbortError");
      if (result === TIMED_OUT || timedOut) return unavailable(detailed, "timeout");
      const parsed = PermissionVerdictSchema.safeParse(
        (result as PermissionVerdictResult | null | undefined)?.verdict,
      );
      if (!parsed.success) return unavailable(detailed, "error", "MalformedVerdict");
      const classification: PermissionClassification = {
        decision: parsed.data.decision,
        reason: parsed.data.reason,
      };
      if (classification.decision === "ask") {
        return detailed
          ? { decision: "ask", fallback: "undecided", reason: classification.reason }
          : classification;
      }
      // 自动决议必须有可展示的依据；只用 trim 检查，不改变有效理由原文。
      if (classification.reason.trim() === "") {
        return unavailable(detailed, "error", "MalformedVerdict");
      }
      remember(key, classification);
      return detailed ? classification : { ...classification };
    } catch (error) {
      if (timedOut) return unavailable(detailed, "timeout");
      if (signal?.aborted) return unavailable(detailed, "error", "AbortError");
      return unavailable(detailed, "error", safeErrorName(error));
    } finally {
      clearTimeout(timer);
      if (onAbort) signal?.removeEventListener("abort", onAbort);
    }
  };

  return {
    classify: async (input) =>
      (await evaluate(input, undefined, false)) as PermissionClassification | undefined,
    classifyDetailed: async (input, signal) =>
      (await evaluate(input, signal, true)) as PermissionPrecheck,
  };
}

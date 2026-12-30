import type { PermissionsService } from "@innocenceharness/harness-permissions";
import { messageText, type HarnessEvent, type MessageProcessor } from "@innocenceharness/harness-session";
import type { ToolExecutionMiddleware } from "@innocenceharness/harness-tools";
import { parseHookDefinitions, type HookDefinition, type ParsedHooks } from "./config";
import type { HookConditionEvaluator } from "./condition";
import { guardedRunner } from "./execution";
import { appendInput, DeferredFeedback, warningBlock, type Contribution } from "./feedback";
import { createHookPermissionGate } from "./gate";
import type { HookRunObserver } from "./history";
import { hookMatchesSubject } from "./matching";
import { attemptRunner, type Attempt, type AttemptRunner } from "./observation";
import { createHookRunner, type HookRunner } from "./runner";
import { createStopFace, type HookLogSink } from "./stop";
import { createToolHooks } from "./tool-hooks";
import {
  extractHookContext, formatHookFailure, renderPromptContextReminder,
  renderSessionStartReminder, renderTurnEndReminder,
} from "./wording";

export const HOOKS_PROCESSOR_NAME = "hooks";
export const HOOKS_PROCESSOR_ORDER = -450;
export const SESSION_START_SOURCE = "startup";

export interface HooksWiringOptions {
  readonly getHooksConfig: () => Promise<unknown>;
  readonly getWorkspaceRoot: () => string;
  readonly getPermissions?: () => PermissionsService | undefined;
  readonly runner?: HookRunner;
  readonly observer?: HookRunObserver;
  readonly log?: HookLogSink;
  readonly isHostShuttingDown?: () => boolean;
  readonly conditionEvaluator?: HookConditionEvaluator;
}

export interface HooksWiring {
  readonly processor: MessageProcessor;
  readonly middleware: ToolExecutionMiddleware;
  readonly dispose: () => Promise<void>;
  handleHarnessEvent(event: HarnessEvent, sessionId?: string): void;
}

/** 每次尝试独立关联其原始反馈，绝不按命令或文字相等推测来源。 */
function collect(
  hook: HookDefinition, { result, feedback }: Attempt, outputs: Contribution[], warnings: Contribution[],
) {
  if (typeof result === "string") warnings.push({ text: result, feedback });
  else if (!result.ok) warnings.push({ text: formatHookFailure(hook, result), feedback });
  else if (result.output.trim()) outputs.push({ text: extractHookContext(result.output), feedback });
}

export function createHooksWiring(options: HooksWiringOptions): HooksWiring {
  const gate = createHookPermissionGate(options);
  const lifetime = new AbortController();
  const queue = new DeferredFeedback(lifetime.signal);
  const runGuarded = guardedRunner(options.runner ?? createHookRunner(), options.conditionEvaluator);
  const execute = attemptRunner(gate, runGuarded, options.observer);
  const run: AttemptRunner = (hook, input, metadata) => execute(hook, {
    ...input,
    signal: input.signal ? AbortSignal.any([lifetime.signal, input.signal]) : lifetime.signal,
  }, metadata);

  let cache: Promise<ParsedHooks> | undefined;
  const loadHooks = () => cache ??= (async (): Promise<ParsedHooks> => {
    try {
      return parseHookDefinitions(await options.getHooksConfig());
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return { hooks: [], warnings: ["hooks config could not be read: " + message] };
    }
  })();

  // 父子会话沿用同一管道。仅首次看到的会话取得启动块，后续输入维持原有前缀/正则匹配。
  let owner: { sessionId: string; childId?: string } | undefined;
  const processor: MessageProcessor = {
    name: HOOKS_PROCESSOR_NAME,
    order: HOOKS_PROCESSOR_ORDER,
    async process(message, context) {
      const { signal, childId } = context;
      if (message.role !== "user" || lifetime.signal.aborted || signal?.aborted) return message;
      const startup = !owner;
      owner ??= { sessionId: context.scope.sessionId, childId };
      const parsed = await loadHooks();
      const text = messageText(message);
      const outputs: Contribution[] = [];
      const warnings: Contribution[] = [];
      const blocks = startup ? [] : queue.take();
      const cwd = options.getWorkspaceRoot();
      for (const hook of parsed.hooks) {
        if (startup) {
          if (hook.event !== "sessionStart" || !hookMatchesSubject(hook, SESSION_START_SOURCE, () => true)) continue;
          collect(hook, await run(hook, { cwd, signal }, { childId, original: text }), outputs, warnings);
        } else {
          if (hook.event !== "userPromptSubmit" || !hookMatchesSubject(hook, text, match => text.startsWith(match))) continue;
          collect(hook, await run(hook, { inputPreview: text, cwd, signal }, { childId }), outputs, warnings);
        }
      }
      if (startup) {
        const summary = renderSessionStartReminder(
          outputs.map(item => item.text), [...parsed.warnings, ...warnings.map(item => item.text)],
        );
        if (summary) blocks.push({ text: summary, contributors: [...outputs, ...warnings] });
      } else {
        for (const item of outputs) blocks.push({ text: renderPromptContextReminder(item.text), contributors: [item] });
        if (warnings.length) blocks.push(warningBlock(warnings));
      }
      for (const block of blocks) appendInput(message, context, block, lifetime.signal);
      return message;
    },
  };

  const middleware = createToolHooks(HOOKS_PROCESSOR_NAME, loadHooks, () => options.getWorkspaceRoot(), run, queue);
  const stop = createStopFace({
    gate, loadHooks, runGuarded, getWorkspaceRoot: options.getWorkspaceRoot, observer: options.observer,
    log: options.log, isHostShuttingDown: options.isHostShuttingDown,
  });
  function dispose() {
    // 停止接收普通命令，撤下尚未消费的延后提示。会话结束命令使用独立的等待预算。
    lifetime.abort();
    queue.take();
    return stop();
  }

  let turnEndInFlight = false;
  async function runTurnEndBatch() {
    if (turnEndInFlight || lifetime.signal.aborted) return;
    turnEndInFlight = true;
    try {
      const parsed = await loadHooks();
      const hooks = parsed.hooks.filter(hook => hook.event === "turnEnd");
      if (!hooks.length || lifetime.signal.aborted) return;
      const cwd = options.getWorkspaceRoot();
      const outputs: Contribution[] = [];
      const warnings: Contribution[] = [];
      for (const hook of hooks) {
        const attempt = await run(hook, { cwd }, { childId: owner?.childId });
        if (lifetime.signal.aborted) return;
        collect(hook, attempt, outputs, warnings);
      }
      // 原有批次完整结束才入队。尚在执行时启动的下一轮不会提前认领。
      const notes = outputs.map(item => ({ ...item, text: renderTurnEndReminder(item.text) }));
      queue.enqueue(notes, warnings);
    } finally {
      turnEndInFlight = false;
    }
  }

  function handleHarnessEvent(event: HarnessEvent, sessionId?: string) {
    if (event.type !== "done" || sessionId === undefined || sessionId !== owner?.sessionId) return;
    void runTurnEndBatch().catch(() => queue.enqueue([], [{ text: "turn-end hook unavailable" }]));
  }

  return { processor, middleware, dispose, handleHarnessEvent };
}

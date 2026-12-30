import type { ToolExecutionMiddleware } from "@innocenceharness/harness-tools";
import type { HookDefinition, ParsedHooks } from "./config";
import { observeResult, type DeferredFeedback } from "./feedback";
import { hookMatchesSubject } from "./matching";
import { explicitExit, type AttemptRunner } from "./observation";
import { appendHookNote, extractHookContext, formatHookFailure, renderContinuationReminder, renderHookVetoContent } from "./wording";

function safePreview(args: Record<string, unknown>): string {
  try { return JSON.stringify(args) ?? ""; } catch { return "[unserializable args]"; }
}

export function createToolHooks(
  name: string, load: () => Promise<ParsedHooks>, workspace: () => string, run: AttemptRunner, queue: DeferredFeedback,
): ToolExecutionMiddleware {
  return {
    name,
    async execute(invocation, next) {
      const { hooks } = await load();
      const { toolName, childId, signal } = invocation;
      const checkActive = () => {
        signal.throwIfAborted();
        queue.lifetime.throwIfAborted();
      };
      checkActive();
      const matches = (hook: HookDefinition) => hookMatchesSubject(hook, toolName, match => match === toolName);
      const pre = hooks.filter(hook => hook.event === "preToolCall" && matches(hook));
      const post = hooks.filter(hook => hook.event === "postToolCall" && matches(hook));
      if (!pre.length && !post.length) return next();
      const inputPreview = safePreview(invocation.args);
      const cwd = workspace();
      const execute = (hook: HookDefinition) => run(hook, { toolName, inputPreview, cwd, signal }, { childId });

      // 仅明确的非零退出可阻止工具。授权失败、进程故障与超时继续走原有延后警告。
      for (const hook of pre) {
        const { result, feedback } = await execute(hook);
        // 钩子自己的截止时间不拦截调用；用户已停止工具或会话已释放时禁止首次执行。
        checkActive();
        if (typeof result === "string") queue.enqueue([], [{ text: result, feedback }]);
        else if (explicitExit(result)) {
          queue.veto({ text: renderContinuationReminder(toolName, hook.command, result.exitCode), feedback });
          return { content: renderHookVetoContent(hook.command, result.exitCode, result.output), isError: true };
        } else if (!result.ok) queue.enqueue([], [{ text: formatHookFailure(hook, result), feedback }]);
      }

      checkActive();
      const result = await next();
      let content = result.content;
      for (const hook of post) {
        if (signal.aborted || queue.lifetime.aborted) break;
        const { result: note, feedback } = await execute(hook);
        if (signal.aborted || queue.lifetime.aborted) break;
        if (typeof note === "string") queue.enqueue([], [{ text: note, feedback }]);
        else if (!note.ok) queue.enqueue([], [{ text: formatHookFailure(hook, note), feedback }]);
        else if (note.output.trim()) {
          content = appendHookNote(content, extractHookContext(note.output));
          observeResult(invocation, content, feedback, queue.lifetime);
        }
      }
      return content === result.content ? result : { ...result, content };
    },
  };
}

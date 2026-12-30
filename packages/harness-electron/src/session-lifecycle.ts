import { textMessage, type Message } from "@innocenceharness/harness-session";
import type { LoopRunOptions, RunLoopFunction } from "@innocenceharness/harness-agent-loop";
import type { ExecutionScopeIdentity } from "@innocenceharness/harness-tools";
import type { PermissionOrigin } from "@innocenceharness/harness-permissions";
import type { SessionKernel } from "./session-kernel";

/** Converts run input into a canonical user message or throws. */
export function canonicalUserMessage(input: string | Message): Message {
  const message = typeof input === "string" ? textMessage("user", input) : input;
  if (message.role !== "user") {
    throw new Error(`AgentSession.run() only accepts user messages (got "${message.role}")`);
  }
  return message;
}

/** Executes message processing and the configured agent loop. */
export async function executeSessionRun(
  kernel: SessionKernel,
  loop: RunLoopFunction,
  canonical: Message,
  runScope: ExecutionScopeIdentity,
  abort: AbortController,
  permissionOrigin?: PermissionOrigin,
) {
  const childId = permissionOrigin?.kind === "subagent" ? permissionOrigin.childId : undefined;
  const inputReceipts: NonNullable<LoopRunOptions["inputReceipts"]> = [];
  const processed = await kernel.services.session.processUserInput(canonical, abort.signal, {
    ...(childId ? { childId } : {}),
    onInputAppended(part, ack) {
      if (part?.type === "text" && typeof part.text === "string" && typeof ack === "function") {
        inputReceipts.push({ part, expected: part.text, ack });
      }
    },
  });
  return loop(processed, {
    ...(inputReceipts.length ? { inputReceipts } : {}),
    signal: abort.signal,
    scope: runScope,
    ...(permissionOrigin ? { permissionOrigin } : {}),
  });
}

/** Waits for an active run, unwinds the kernel, and preserves dispose errors. */
export async function settleSessionKernel(
  kernel: SessionKernel,
  active: Promise<unknown> | undefined,
): Promise<void> {
  if (active) await active.catch(() => {});
  const errors: unknown[] = [];
  try {
    await kernel.ctx.fiber.dispose();
  } catch (error) {
    errors.push(error);
  }
  for (const fiber of kernel.pluginFibers) errors.push(...fiber.unwindErrors);
  if (errors.length > 0) {
    const detail = errors
      .map((error) => (error instanceof Error ? error.message : String(error)))
      .join("; ");
    throw new AggregateError(errors, `plugin dispose failed: ${detail}`);
  }
}

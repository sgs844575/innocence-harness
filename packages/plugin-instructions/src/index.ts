import path from "node:path";
import type { Context } from "@innocenceharness/kernel";
import type { Message, MessageProcessorContext, TextPart } from "@innocenceharness/harness-session";
import type { InstructionReceipt, InstructionReport } from "./inspection";
import { inspect } from "./inspect";

export type * from "./inspection";
export { INSTRUCTION_FILE_CANDIDATES, INSTRUCTION_MAX_BYTES, type InstructionFile } from "./candidates";
export { buildInstructionEnvelope, capInstructionContent, inspectInstructions, readInstructionFile } from "./inspect";

/** The command shell template the Bash tool executes commands through
 *  (host-resolved from the terminalShell setting; same shape tools-shell
 *  consumes as `commandShell`). */
export interface CommandShellTemplate {
  file: string;
  args: readonly string[];
}

export interface InstructionsPluginOptions {
  /** Workspace root of the session; empty/undefined means no instruction file. */
  getWorkspaceRoot: () => string | undefined;
  /** 临时会话只核对本次起点，不继承数据目录或其祖先的规则。 */
  startOnly?: boolean;
  /** 宿主已登记的工作树根。其指针丢失时禁止穿透到父项目。 */
  worktreeRoot?: string;
  /** 只在原始片段确实入账时转交本次选取依据。 */
  onInstructionsAppended?: InstructionReceipt;
  /**
   * True when this session continues stored history (the host rebuilt the
   * session with a transcript seed); the injected envelopes are already in
   * the stored first turn, so fresh injections would duplicate them.
   */
  isContinuationSession?: () => boolean;
  /** The command shell the Bash tool uses; absent = platform-default
   *  expansion (the envelope says so instead of naming a shell). */
  getCommandShell?: () => CommandShellTemplate | undefined;
  /** Clock seam for tests; defaults to the real current time. */
  now?: () => Date;
  /** Platform seam for tests; defaults to the real process platform. */
  platform?: NodeJS.Platform;
}

export interface InstructionsPlugin {
  readonly name: "instructions";
  apply(ctx: Context): void;
}

/**
 * Pipeline position: after the host processors (0) and the early
 * skill-expansion pass (-1000), ahead of the reminders tail (900) — the
 * envelopes land on the same outbound first turn the reminders append to.
 */
const INSTRUCTIONS_PROCESSOR_ORDER = 800;

const WEEKDAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"] as const;

function pad(value: number): string {
  return String(value).padStart(2, "0");
}

/** Human label for the process platform (kept neutral, no vendor names). */
export function osLabel(platform: NodeJS.Platform): string {
  switch (platform) {
    case "win32":
      return "Windows";
    case "darwin":
      return "macOS";
    case "linux":
      return "Linux";
    default:
      return platform;
  }
}

/** Syntax hint derived from the resolved shell executable. */
export function describeCommandShell(shell: CommandShellTemplate): string {
  const name = path.basename(shell.file).toLowerCase();
  // powershell/pwsh 判定必须先于 bash/sh：名字里都含 "sh"。
  if (name.includes("powershell") || name.includes("pwsh")) {
    return "PowerShell syntax";
  }
  if (name.includes("bash") || name.includes("sh")) {
    return "bash syntax (POSIX-compatible)";
  }
  if (name.startsWith("cmd")) {
    return "cmd.exe syntax (CMD builtins and %VAR% expansion)";
  }
  if (name.startsWith("wsl")) {
    return "Linux commands inside the WSL bash environment";
  }
  return "unknown shell — verify syntax with a harmless probe before relying on it";
}

/**
 * The environment header injected FIRST on every new session's opening
 * turn: wall-clock time with UTC offset, time zone, operating system, and
 * the exact command shell the Bash tool runs commands through.
 */
export function buildEnvironmentEnvelope(
  now: Date,
  platform: NodeJS.Platform,
  shell: CommandShellTemplate | undefined,
): string {
  const offsetMinutes = -now.getTimezoneOffset();
  const sign = offsetMinutes >= 0 ? "+" : "-";
  const abs = Math.abs(offsetMinutes);
  const offset = `UTC${sign}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`;
  const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone || "unknown";
  const lines = [
    "<system-reminder>",
    "Session environment (captured at the start of this session):",
    `- Time: ${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())} ` +
      `${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())} ` +
      `(${WEEKDAYS[now.getDay()]}) ${offset}`,
    `- Time zone: ${timeZone}`,
    `- Operating system: ${osLabel(platform)} (${platform})`,
  ];
  if (shell) {
    const invocation = [shell.file, ...shell.args, "<command>"].map((part) =>
      /\s/.test(part) ? `"${part}"` : part,
    ).join(" ");
    lines.push(`- Command shell (used by the Bash tool): ${invocation} — ${describeCommandShell(shell)}`);
  } else {
    lines.push("- Command shell (used by the Bash tool): the platform default shell expansion");
  }
  lines.push("Write shell commands for that shell only.", "</system-reminder>");
  return lines.join("\n");
}

function registerReceipt(
  context: MessageProcessorContext, part: TextPart, report: InstructionReport, notify?: InstructionReceipt,
) {
  if (!notify || !context.onInputAppended) return;
  const original = part.text;
  let pending = true;
  try {
    context.onInputAppended(part, () => {
      if (!pending || part.type !== "text" || part.text !== original) return;
      pending = false;
      try {
        void Promise.resolve(notify(part, report)).catch(() => {});
      } catch { /* 证据写入失败不干扰会话。 */ }
    });
  } catch { /* 缺少可靠回执时保留未知。 */ }
}

export function createInstructionsPlugin(options: InstructionsPluginOptions): InstructionsPlugin {
  return {
    name: "instructions",
    apply(ctx) {
      let attempted = false;
      ctx.session.registerProcessor({
        name: "instructions",
        order: INSTRUCTIONS_PROCESSOR_ORDER,
        inheritToSubagents: false,
        async process(message: Message, context: MessageProcessorContext): Promise<Message> {
          if (attempted || message.role !== "user" || context.childId) return message;
          attempted = true;
          // 路由可能仅有分叉种子。宿主的明确判断优先于会话历史。
          const continuation = options.isContinuationSession?.() ?? !!context.history?.().length;
          if (continuation) return message;
          const environment: TextPart = {
            type: "text",
            text: buildEnvironmentEnvelope(
              options.now?.() ?? new Date(), options.platform ?? process.platform, options.getCommandShell?.(),
            ),
          };
          const root = options.getWorkspaceRoot();
          const result = root ? await inspect(root, { signal: context.signal, startOnly: options.startOnly, worktreeRoot: options.worktreeRoot }) : undefined;
          context.signal.throwIfAborted();
          message.parts.push(environment);
          if (!result || options.getWorkspaceRoot() !== root) return message;
          const { inspection, notices } = result;
          const evidence: TextPart = inspection.envelope ? { type: "text", text: inspection.envelope } : environment;
          if (evidence !== environment) message.parts.push(evidence);
          if (notices.length) message.parts.push({ type: "text", text: notices.join("\n") });
          registerReceipt(context, evidence, inspection.report, options.onInstructionsAppended);
          return message;
        },
      });
    },
  };
}

export default createInstructionsPlugin;

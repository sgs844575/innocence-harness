// Workspace instructions plugin: injects two message-side envelopes into the
// FIRST user turn of every NEW session — an environment header (current
// time, time zone, operating system, and the command shell the Bash tool
// actually uses, resolved from the terminalShell setting) FIRST, then the
// workspace instruction file (AGENTS.md by default; legacy AGENT.md and case
// variants remain accepted) — the system prompt is never touched
// (caching discipline). Factory form (same staged shape as the reminders
// plugin) so the host session composition supplies the workspace root, the
// continuation signal, and the command-shell template. Continuation
// sessions (rebuilt from a stored transcript seed) skip both injections:
// their stored first turn already carries the envelopes.
import fs from "node:fs/promises";
import path from "node:path";
import type { Context } from "@innocenceharness/kernel";
// Type-only import: also pulls the `ctx.session` service augmentation of
// harness-session into this compilation, mirroring plugin-reminders.
import type { Message, MessageProcessorContext } from "@innocenceharness/harness-session";

/**
 * Candidate file names at the workspace root, first match wins: the plural
 * AGENTS.md forms are the current defaults; singular legacy names remain
 * accepted for read compatibility.
 */
export const INSTRUCTION_FILE_CANDIDATES = ["AGENTS.md", "agents.md", "AGENT.md", "agent.md"] as const;

/** Injection budget (bytes): oversized files truncate with a visible note. */
export const INSTRUCTION_MAX_BYTES = 100 * 1024;

export interface InstructionFile {
  /** Actual loaded file name. */
  fileName: string;
  content: string;
  /** Other non-empty candidate files in candidate order, excluding realpath aliases. */
  ignored: readonly string[];
}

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

/** Wraps the file body in the shared message-side envelope shape. */
export function buildInstructionEnvelope(fileName: string, content: string): string {
  return [
    "<system-reminder>",
    `Workspace instructions loaded from ${fileName} at the start of this session:`,
    "",
    content,
    "",
    "</system-reminder>",
  ].join("\n");
}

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

/**
 * Truncates oversized content to the byte budget on a character boundary and
 * appends a note pointing at the Read tool for the remainder.
 */
export function capInstructionContent(content: string, maxBytes: number = INSTRUCTION_MAX_BYTES): string {
  if (Buffer.byteLength(content, "utf8") <= maxBytes) return content;
  let clipped = content;
  while (Buffer.byteLength(clipped, "utf8") > maxBytes) {
    clipped = clipped.slice(0, Math.floor(clipped.length * 0.9));
  }
  if (/[\uD800-\uDBFF]$/.test(clipped)) clipped = clipped.slice(0, -1);
  return `${clipped}\n\n[Truncated: this file exceeds the ${maxBytes}-byte injection budget; read the rest with the Read tool when needed.]`;
}

/** Reads a regular candidate file only when its UTF-8 content is non-empty. */
async function readNonEmptyCandidate(file: string): Promise<string | null> {
  const stat = await fs.stat(file).catch(() => null);
  if (!stat?.isFile()) return null;
  const raw = await fs.readFile(file, "utf8").catch(() => null);
  return raw === null || raw.trim() === "" ? null : raw;
}

/**
 * Reads the first existing non-empty instruction file under root and records
 * other non-empty candidates for the optional coexistence notice. Read
 * failures and missing files yield null (best-effort: a missing instruction
 * file simply means nothing to inject).
 */
export async function readInstructionFile(root: string): Promise<InstructionFile | null> {
  for (const name of INSTRUCTION_FILE_CANDIDATES) {
    const file = path.join(root, name);
    const raw = await readNonEmptyCandidate(file);
    if (raw === null) continue;

    const loadedRealPath = await fs.realpath(file).catch(() => null);
    const ignored: string[] = [];
    if (loadedRealPath) {
      const seenRealPaths = new Set([loadedRealPath]);
      for (const other of INSTRUCTION_FILE_CANDIDATES) {
        if (other === name) continue;
        const otherFile = path.join(root, other);
        if (await readNonEmptyCandidate(otherFile) === null) continue;
        const otherRealPath = await fs.realpath(otherFile).catch(() => null);
        if (!otherRealPath || seenRealPaths.has(otherRealPath)) continue;
        seenRealPaths.add(otherRealPath);
        ignored.push(other);
      }
    }
    return { fileName: name, content: raw, ignored };
  }
  return null;
}

export function createInstructionsPlugin(options: InstructionsPluginOptions): InstructionsPlugin {
  return {
    name: "instructions",
    apply(ctx) {
      // One attempt per session composition: only the first processed turn
      // decides (inject, or consume the attempt on skip). A file created
      // mid-session is picked up by the NEXT session.
      let attempted = false;
      ctx.session.registerProcessor({
        name: "instructions",
        order: INSTRUCTIONS_PROCESSOR_ORDER,
        // Parent-session only: subagent children inherit the parent's context
        // goals, not the workspace onboarding envelope.
        inheritToSubagents: false,
        async process(message: Message, _context: MessageProcessorContext): Promise<Message> {
          if (attempted) return message;
          attempted = true;
          if (options.isContinuationSession?.()) return message;
          // 环境信封恒在最前：与指令文件是否存在无关（时间/系统/命令行
          // 对每个新会话都是有效上下文）。
          message.parts.push({
            type: "text",
            text: buildEnvironmentEnvelope(
              options.now?.() ?? new Date(),
              options.platform ?? process.platform,
              options.getCommandShell?.(),
            ),
          });
          const root = options.getWorkspaceRoot();
          if (!root) return message;
          const file = await readInstructionFile(root);
          if (!file) return message;
          message.parts.push({
            type: "text",
            text: buildInstructionEnvelope(file.fileName, capInstructionContent(file.content)),
          });
          if (file.ignored.length > 0) {
            message.parts.push({
              type: "text",
              text: file.ignored.map((other) =>
                `Note: ${other} also exists at the workspace root but is not loaded; only ${file.fileName} is used as workspace instructions. Do not read or follow the other file unless the user asks.`,
              ).join("\n"),
            });
          }
          return message;
        },
      });
    },
  };
}

// Distribution default (kernel-loader unwrapExports convention): the factory,
// so a disk-loaded module resolves to the single entry point hosts configure.
export default createInstructionsPlugin;

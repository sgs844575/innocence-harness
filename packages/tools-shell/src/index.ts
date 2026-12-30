import type { Context } from "@innocenceharness/kernel";
import {
  type Tool,
  type ToolContext,
} from "@innocenceharness/harness-tools";
import { DEFAULT_TIMEOUT_MS, runCommand } from "./command";
import { shellSyntax, type CommandShell } from "./command-shell";

export { runCommand, type RunCommandOptions, type RunCommandResult } from "./command";

export type ShellTranscriptEvent =
  | {
      type: "started";
      sessionId: string;
      taskId: string;
      routeId: string;
      invocationId: string;
      command: string;
      ptyId?: string;
    }
  | {
      type: "output";
      sessionId: string;
      taskId: string;
      routeId: string;
      invocationId: string;
      data: string;
      stream: "stdout" | "stderr";
      ptyId?: string;
    }
  | {
      type: "completed";
      sessionId: string;
      taskId: string;
      routeId: string;
      invocationId: string;
      exitCode: number | null;
      timedOut: boolean;
      error?: string;
      ptyId?: string;
    };

interface ShellTranscriptRegistry {
  listeners: Set<(event: ShellTranscriptEvent) => void>;
}

const shellTranscriptRegistryKey = Symbol.for("innocenceharness.tools-shell.transcript");

function shellTranscriptRegistry(): ShellTranscriptRegistry {
  const global = globalThis as typeof globalThis & {
    [shellTranscriptRegistryKey]?: ShellTranscriptRegistry;
  };
  return (global[shellTranscriptRegistryKey] ??= { listeners: new Set() });
}

export function subscribeShellTranscript(listener: (event: ShellTranscriptEvent) => void): () => void {
  const registry = shellTranscriptRegistry();
  registry.listeners.add(listener);
  return () => registry.listeners.delete(listener);
}

function publishShellTranscript(event: ShellTranscriptEvent): void {
  for (const listener of [...shellTranscriptRegistry().listeners]) {
    try { listener(event); } catch { /* 一个观察者失败不应打断执行或后续通知。 */ }
  }
}

/** shell 插件工厂配置：宿主按 terminalShell 设置解析的命令 shell 模板。 */
export interface ShellPluginConfig {
  commandShell?: CommandShell;
}

/** Bash-like shell tool: runs commands in the workspace root. */
export function createBashTool(config: ShellPluginConfig = {}): Tool {
  const commandShell = config.commandShell && {
    file: config.commandShell.file, args: [...config.commandShell.args],
  };
  return {
    name: "Bash",
    description:
      "Run a command in the workspace root. " + shellSyntax(commandShell) +
      " This syntax takes precedence over shell hints in earlier messages." +
      " Commands have a timeout and long output is truncated. Check stderr on failure.",
    readOnly: false,
    sideEffect: "process",
    parameters: {
      type: "object",
      properties: {
        command: { type: "string", description: "The exact command to run." },
        timeoutMs: { type: "integer", description: "Optional timeout in milliseconds. Defaults to " + DEFAULT_TIMEOUT_MS + "." },
      },
      required: ["command"],
    },
    async validateArgs(args) {
      const command = args.command;
      if (typeof command !== "string" || command.trim().length === 0) {
        throw new Error("缺少必填参数 command（字符串）");
      }
    },
    permissionResource(args) {
      // scope 与持久化同粒度：完整命令原文（项目规则按 token 前缀匹配）。
      return {
        action: "execute",
        kind: "command",
        scope: String(args.command ?? ""),
      };
    },
    async execute(args, ctx: ToolContext) {
      const command = requireCommand(args);
      const scope = ctx.scope;
      const identity = {
        sessionId: scope.sessionId ?? "",
        taskId: scope.taskId ?? "",
        routeId: scope.routeId ?? "main",
        invocationId: scope.invocationId,
      };
      publishShellTranscript({ type: "started", ...identity, command });
      const result = await runCommand({
        command,
        cwd: ctx.workspaceRoot,
        timeoutMs: typeof args.timeoutMs === "number" ? args.timeoutMs : undefined,
        signal: ctx.signal,
        onOutput: (stream, data) => publishShellTranscript({ type: "output", ...identity, data, stream }),
        ...(commandShell ? { commandShell } : {}),
      });
      const parts: string[] = [];
      if (result.stdout) parts.push(result.stdout);
      if (result.stderr) parts.push(`[stderr]\n${result.stderr}`);
      if (result.timedOut) parts.push(`[命令超时被终止（>${Math.round((typeof args.timeoutMs === "number" ? args.timeoutMs : DEFAULT_TIMEOUT_MS) / 1000)}s）]`);
      if (result.aborted) parts.push("[命令已取消]");
      const ok = !result.timedOut && !result.aborted && result.exitCode === 0;
      publishShellTranscript({
        type: "completed",
        ...identity,
        exitCode: result.exitCode,
        timedOut: result.timedOut,
        ...(ok ? {} : { error: result.timedOut ? "command timed out" : result.aborted ? "command aborted" : "command failed" }),
      });
      return {
        content: parts.join("\n") || (result.exitCode === null ? "[无输出，退出码未知]" : `[无输出，退出码 ${result.exitCode}]`),
        isError: !ok,
        ...(result.aborted ? { outcome: "aborted" } : result.timedOut ? { outcome: "timeout" } : {}),
      };
    },
  };
}

/** Zero-config Bash tool（默认 { shell: true } 平台展开）。 */
export const bashTool: Tool = createBashTool();

function requireCommand(args: Record<string, unknown>): string {
  const command = args.command;
  if (typeof command !== "string" || command.trim().length === 0) {
    throw new Error("缺少必填参数 command（字符串）");
  }
  return command;
}

/**
 * Shell tools plugin factory — registers the Bash tool. The staged default
 * export is THIS factory: hosts assemble the command shell from the session's
 * settings snapshot (terminalShell → resolveCommandShell in the composition
 * root); zero-config keeps the platform default `{ shell: true }` spawn.
 */
export function createShellPlugin(config: ShellPluginConfig = {}) {
  return {
    name: "shell",
    apply(ctx: Context) {
      ctx.tools.register(createBashTool(config));
    },
  };
}

/** Zero-config plugin（默认 { shell: true } 平台展开）。 */
export const ShellPlugin = createShellPlugin();

// Distribution default (kernel-loader unwrapExports convention): the factory,
// so a disk-loaded module resolves to the single entry point hosts configure.
export default createShellPlugin;

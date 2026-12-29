// Hook command permission gate (final review round, finding 1): no hook
// command executes until its command string has one permission resolution
// — declarative hooks are configuration-borne code execution, and a
// project-layer declaration must not run silently on the first message
// after cloning a third-party repository. The gate consumes the
// permissions spine exactly like the planflow plugin (ctx.permissions read
// at call time, ServiceTable liveness respected) and resolves a synthetic
// resource {action:"run", kind:"hook", scope:<executable name>} through
// the ordinary engine pipeline, so mode rules, session grants and the ask
// stage all apply: a user approving the ask authorizes that command, an
// "allow for this session" answer becomes an engine session grant, and the
// gate itself additionally caches allowed command strings for the current
// engine and permission revision only. A denial is NOT
// cached — a denied ask re-asks on the next encounter, matching how a
// denied tool call behaves. User-carried and project-carried declarations
// pass the same gate (one uniform authorization surface).
//
// The authorization surface is fail-CLOSED: when the permissions service
// is absent (host without the spine, or the fiber's absence window) the
// command is skipped with a warning. This is deliberately stricter than
// the executor's fail-open rule — a missing gate is a missing
// authorization, not a broken hook.
import type { PermissionsService } from "@innocenceharness/harness-permissions";
import type { HookDefinition } from "./config";
import { formatPermissionSkip } from "./wording";

/** Tool name stamped on the gate's permission requests. */
export const HOOKS_PERMISSION_TOOL_NAME = "hooks";

export interface HookGateOptions {
  /**
   * Reads the permissions spine service; undefined while the fiber is
   * absent (fail-closed skip). Mirrors the planflow ctx.permissions read.
   */
  readonly getPermissions?: () => PermissionsService | undefined;
}

export interface HookPermissionGate {
  /**
   * Decides whether one hook may execute. Null when the command is
   * authorized (now or earlier in this wiring instance); otherwise the
   * warning line describing the skip.
   */
  authorize(hook: HookDefinition, signal?: AbortSignal): Promise<string | null>;
  /** 本次执行单独持有复核函数，防止后续调用的新授权替代旧许可。 */
  permit?(hook: HookDefinition, signal?: AbortSignal): Promise<string | HookPermit>;
}

export type HookPermit = () => boolean;

/** Canonical command key: whitespace-collapsed full command string. */
export function normalizeHookCommand(command: string): string {
  return command.trim().split(/\s+/).filter((token) => token.length > 0).join(" ");
}

export function createHookPermissionGate(options: HookGateOptions): HookPermissionGate {
  let active: { engine: PermissionsService["engine"]; revision?: number; commands: Set<string> } | undefined;

  function current() {
    try {
      const engine = options.getPermissions?.()?.engine;
      if (!engine) return active = undefined;
      // 静态宿主的旧端口没有代次，仍须核对引擎身份和服务存活状态。
      const revision = engine.getRevision?.();
      if (active?.engine !== engine || active.revision !== revision) {
        active = { engine, revision, commands: new Set() };
      }
      return active;
    } catch {
      return active = undefined;
    }
  }

  async function permit(hook: HookDefinition, signal?: AbortSignal): Promise<string | HookPermit> {
    const key = normalizeHookCommand(hook.command);
    const scope = current();
    if (!scope) return formatPermissionSkip(hook, "no permission service is available to authorize hook commands");
    const valid = () => !signal?.aborted && current() === scope;
    if (signal?.aborted || !key) return formatPermissionSkip(hook, "hook unavailable");
    if (scope.commands.has(key)) return valid;
    try {
      const resolution = await scope.engine.resolve(
        {
          toolName: HOOKS_PERMISSION_TOOL_NAME,
          resource: { action: "run", kind: "hook", scope: key.split(" ")[0] },
          args: { command: key },
        },
        { readOnly: false, sideEffect: "process" },
        signal,
      );
      if (!valid()) return formatPermissionSkip(hook, "permission context changed");
      if (resolution.decision !== "allow") return formatPermissionSkip(hook, resolution.reason);
      scope.commands.add(key);
      return valid;
    } catch (error) {
      if (!valid()) return formatPermissionSkip(hook, "permission context changed");
      return formatPermissionSkip(hook, error instanceof Error ? error.message : String(error));
    }
  }

  return {
    permit,
    async authorize(hook, signal) {
      const result = await permit(hook, signal);
      if (typeof result === "string") return result;
      return result() ? null : formatPermissionSkip(hook, "permission context changed");
    },
  };
}
